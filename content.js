// CMD·AI Bridge — Content Script v6.1
// ISOLATED world → envía datos al MAIN world via CustomEvent 'cmd-update'
// El interceptor.js (MAIN world) mantiene window.CMD que el popup lee
'use strict';
(function() {

var _enabled      = false;
var _candleCount  = 0;
var _lastSent     = 0;
var _lastLiveSent = 0;
var _liveInterval = 5;
var _liveTick     = 0;
var _candles      = {};
var _activeAsset  = null;
var _tf           = 60;

var _allAssets    = {};
var _lastPrices   = {};
var _spreadHist   = {};
var _tickTimes    = {};

var _balance      = null;
var _openOptions  = [];
var _historyInit  = false;
var _payout       = null;
var _payoutAsset  = null;
var _speedRef     = {};

// ── Reloj interno de vela ───────────────────────────────────────
var _clockAsset    = null;  // activo activo del reloj
var _clockStart    = null;  // timestamp cuando empezó la vela actual
var _clockColor    = 'G';   // color actual de la vela en formación
var _clockTimer    = null;  // el setInterval

function _startClock(asset, color, startTs) {
  _clockAsset = asset;
  _clockColor = color;
  _clockStart = startTs || Date.now();
  if (_clockTimer) return; // ya corriendo
  _clockTimer = setInterval(function() {
    if (!_clockStart) return;
    var elapsed   = (Date.now() - _clockStart) / 1000;
    var remaining = Math.max(0, _tf - elapsed);
    if (remaining <= 0) { _clockStart = null; }
  }, 100);
}

function _stopClock() {
  if (_clockTimer) { clearInterval(_clockTimer); _clockTimer = null; }
  _clockStart = null;
  _clockAsset = null;
}

function log(m){ console.log('[CMD Bridge v6]', m); }

// ── Normalizar nombre de activo ───────────────────────────────
function normalizeAsset(a) {
  if (!a) return '';
  return String(a).toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/OTC$/,'')
    .replace(/^#/,'');
}

// ── Enviar meta al background ─────────────────────────────────
function sendMeta(data) {
  try { chrome.runtime.sendMessage({ type:'meta', data:data }); } catch(e) {}
}

// ── Spread sintético (bid-ask estimado de ticks históricos) ───
function _calcSpreadSynthetic(asset) {
  var prices = _lastPrices[asset];
  if (!prices || prices.length < 2) return 0;
  var diffs = [];
  for (var i = 1; i < prices.length; i++) {
    var d = Math.abs(prices[i] - prices[i-1]);
    if (d > 0) diffs.push(d);
  }
  if (!diffs.length) return 0;
  diffs.sort(function(a,b){return a-b;});
  return diffs[Math.floor(diffs.length * 0.25)] || 0; // percentil 25
}

// ── Spread promedio histórico ─────────────────────────────────
function _avgSpread(asset) {
  var h = _spreadHist[asset];
  if (!h || !h.length) return 0;
  return h.reduce(function(s,v){return s+v;},0) / h.length;
}

// ── Sesión de mercado ─────────────────────────────────────────
function _getSession(unixSec) {
  var d = new Date(unixSec * 1000);
  var h = d.getUTCHours();
  if (h >= 0  && h < 7)  return { name:'Asia',    color:'#29b6f6' };
  if (h >= 7  && h < 9)  return { name:'Overlap A/E', color:'#ab47bc' };
  if (h >= 9  && h < 13) return { name:'Europa',  color:'#66bb6a' };
  if (h >= 13 && h < 17) return { name:'Overlap E/NY', color:'#ffa726' };
  if (h >= 17 && h < 21) return { name:'NY',      color:'#ef5350' };
  return                         { name:'Off',     color:'#546e7a' };
}

// ── Enviar estado completo al MAIN world (interceptor.js) ─────
function _pushState() {
  document.dispatchEvent(new CustomEvent('cmd-update', { detail: {
    type        : 'state',
    enabled     : _enabled,
    balance     : _balance,
    payout      : _payout,
    asset       : _activeAsset,
    openOptions : _openOptions.length,
    candleCount : _candleCount,
  }}));
}

function _pushLiveTick(data) {
  document.dispatchEvent(new CustomEvent('cmd-update', { detail: { type:'liveTick', data:data }}));
}

function _pushLastCandle(data) {
  document.dispatchEvent(new CustomEvent('cmd-update', { detail: {
    type:'lastCandle', data:data, candleCount:_candleCount,
  }}));
}

// ════════════════════════════════════════════════════════════════
// WS — recibe mensajes del interceptor via CustomEvent
// ════════════════════════════════════════════════════════════════
document.addEventListener('cmd-ws-message', function(evt) {
  if (!evt.detail || !evt.detail.data) return;
  var raw = evt.detail.data;
  if (typeof raw !== 'string') return;
  // Sin guard _enabled: window.CMD se actualiza siempre
  // sendMessage al background solo ocurre si _enabled (más abajo)

  var payload = raw;
  // Strip Socket.IO prefix: handles 42[..], 451-[..], 2, 3, etc.
  var _jsonStart = raw.search(/[\[{]/);
  if (_jsonStart > 0) payload = raw.substring(_jsonStart);
  else if (_jsonStart < 0) return; // no JSON

  var parsed;
  try { parsed = JSON.parse(payload); }
  catch(e) { return; } // JSON inválido — ignorar silenciosamente

  if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
    var evtName = parsed[0].toLowerCase();
    var evtData = parsed[1] || {};

    if (evtName.indexOf('balance') >= 0) {
      handleObjectMessage({ balance: evtData.balance || evtData.value || evtData });
      return;
    }
    if (evtName.indexOf('asset') >= 0 || evtName.indexOf('payout') >= 0 ||
        evtName.indexOf('symbol') >= 0 || evtName.indexOf('instrument') >= 0) {
      handleObjectMessage(evtData); return;
    }
    if (evtName.indexOf('option') >= 0 || evtName.indexOf('trade') >= 0 ||
        evtName.indexOf('deal') >= 0) {
      if (Array.isArray(evtData)) handleObjectMessage({ open_options: evtData });
      else handleObjectMessage(evtData);
      return;
    }
    if (evtName.indexOf('candle') >= 0 || evtName.indexOf('history') >= 0) {
      var hist = Array.isArray(evtData) ? evtData : (evtData.candles || evtData.data || []);
      if (hist.length > 5) { handleCandleHistory(hist); return; }
    }
    if (Array.isArray(parsed[1]) && Array.isArray(parsed[1][0])) {
      processPriceArray(parsed[1]); return;
    }
    return;
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (parsed.asset && parsed.history && Array.isArray(parsed.history)) {
      var hAsset = parsed.asset;
      var hPrices = parsed.history;
      var hConverted = [];
      for (var hi = 0; hi < hPrices.length; hi++) {
        if (Array.isArray(hPrices[hi]) && hPrices[hi].length >= 2) {
          hConverted.push([hAsset, hPrices[hi][0], hPrices[hi][1]]);
        }
      }
      if (hConverted.length > 0) {
        console.log('[CMD] History prices:', hConverted.length, 'ticks for', hAsset);
        processPriceArray(hConverted);
        setTimeout(function() {
          if (_fCanvas && _fCtx && !_fRaf) { _fRaf=true; requestAnimationFrame(_forceDraw); }
        }, 200);
        return;
      }
    }
    handleObjectMessage(parsed); return;
  }

  if (Array.isArray(parsed)) {
    if (parsed.length >= 1 && Array.isArray(parsed[0]) && parsed[0].length >= 3
        && typeof parsed[0][0] === 'string' && typeof parsed[0][2] === 'number') {
      processPriceArray(parsed); return;
    }
    if (parsed.length > 10 && Array.isArray(parsed[0]) && parsed[0].length >= 3
        && typeof parsed[0][0] === 'number') {
      handleCandleHistory(parsed); return;
    }
    processPriceArray(parsed);
  }
});

// ════════════════════════════════════════════════════════════════
// OBJETO: balance, payout, opciones
// ════════════════════════════════════════════════════════════════
function handleObjectMessage(msg) {
  if (msg.payout !== undefined || msg.profit_percent !== undefined || msg.yield !== undefined) {
    var rawPay = msg.payout || msg.profit_percent || (msg.yield ? msg.yield * 100 : null);
    if (rawPay !== null) {
      var pay = parseFloat(rawPay);
      if (pay > 0 && pay <= 1) pay = Math.round(pay * 100);
      if (pay > 1 && pay <= 100) {
        _payout = pay; _payoutAsset = msg.asset || msg.symbol || _activeAsset || '?';
        _pushState();
        sendMeta({ type:'payout', value:pay, asset:_payoutAsset });
      }
    }
    return;
  }
  if (msg.balance !== undefined || msg.user_balance !== undefined ||
      msg.data_balance !== undefined || msg.currentBalance !== undefined) {
    var bal = parseFloat(msg.balance||msg.user_balance||msg.data_balance||msg.currentBalance||0);
    if (bal > 0 && bal !== _balance) {
      _balance = bal; _pushState();
      sendMeta({ type:'balance', value:bal });
    }
    return;
  }
  if (msg.open_options || msg.openOptions || msg.deals) {
    var opts = msg.open_options || msg.openOptions || msg.deals || [];
    if (Array.isArray(opts)) {
      _openOptions = opts.map(function(o){
        return { dir:o.direction||o.dir||o.action||'?',
                 amount:parseFloat(o.amount||o.bet||0),
                 asset:o.asset||o.pair||'', expiry:o.expiry||o.time||0 };
      });
      _pushState();
      sendMeta({ type:'open_options', value:_openOptions.length,
        buys:_openOptions.filter(function(o){return /up|call|buy/i.test(o.dir);}).length,
        sells:_openOptions.filter(function(o){return /down|put|sell/i.test(o.dir);}).length });
    }
    return;
  }
  if (msg.candles || msg.history || msg.data) {
    var h2 = msg.candles || msg.history || msg.data;
    if (Array.isArray(h2) && h2.length > 5) handleCandleHistory(h2);
    return;
  }
  if (msg.updateStream !== undefined) return;
}

// ════════════════════════════════════════════════════════════════
// HISTORIAL INICIAL
// ════════════════════════════════════════════════════════════════
function handleCandleHistory(hist) {
  if (_historyInit || hist.length < 5) return;
  var validCandles = [];
  hist.forEach(function(item) {
    var arr   = Array.isArray(item) ? item : [item.asset||'',item.ts||item.time||0,item.close||item.c||0];
    var ts    = parseFloat(arr[1]);
    var close = parseFloat(arr[2]);
    var open  = parseFloat(arr[3] !== undefined ? arr[3] : arr[2]);
    var high  = parseFloat(arr[4] !== undefined ? arr[4] : close * 1.001);
    var low   = parseFloat(arr[5] !== undefined ? arr[5] : close * 0.999);
    if (isNaN(close) || isNaN(ts) || close <= 0) return;
    var color = close >= open ? 'G' : 'R';
    var body  = Math.abs(close - open);
    var range = high - low || body || close * 0.0001;
    var br    = Math.min(1, body / range);
    validCandles.push({ color:color, str:parseFloat((br*6+2).toFixed(2)), ts:ts,
      open:open,high:high,low:low,close:close, body:body,range:range,
      bodyRatio:br,wickRatio:1-br, ticks:null,tickSpeed:null,spread:null,spreadMult:null,
      corr:null,session:null,fromHistory:true });
  });
  if (validCandles.length < 5) return;
  validCandles.sort(function(a,b){ return a.ts - b.ts; });
  chrome.runtime.sendMessage({ type:'history_init', candles:validCandles.slice(-100) });
  _historyInit = true;
  log('Historial: '+Math.min(validCandles.length,100)+' velas enviadas');

  // Cargar historial al buffer del chart — así se ve desde el primer momento
  _chartData = [];
  validCandles.slice(-80).forEach(function(c) {
    _chartData.push({ color:c.color, str:c.str||5, close:c.close||0 });
  });

}

// ════════════════════════════════════════════════════════════════
// TICK A TICK
// ════════════════════════════════════════════════════════════════
function processPriceArray(msg) {
  if (!Array.isArray(msg)) return;
  var forceOnly = !_enabled;
  msg.forEach(function(item) {
    if (!Array.isArray(item) || item.length < 3) return;
    var asset  = String(item[0]);
    var ts     = parseFloat(item[1]);
    var price  = parseFloat(item[2]);
    var extra3 = item[3] !== undefined ? parseFloat(item[3]) : null;
    var extra4 = item[4] !== undefined ? parseFloat(item[4]) : null;
    var bid=null, ask=null, realVolume=null;
    if (extra3 !== null && !isNaN(extra3)) {
      if (Math.abs(extra3-price)/price < 0.01) bid=extra3;
      else if (extra3 > 100) realVolume=extra3;
    }
    if (extra4 !== null && !isNaN(extra4) && bid !== null) ask=extra4;
    if (!asset || isNaN(price) || isNaN(ts)) return;

    // ── FORCE OVERLAY: gestión de velas independiente ────────────
    // Funciona siempre, incluso con bridge OFF
    // Mantenemos un mini-candle propio para el overlay
    if (asset===_activeAsset||!_activeAsset) {
      if (!_fEl) _ensureForce();

      // Detectar cambio de vela usando period desde ts
      var fPeriod = Math.floor(ts / _tf);
      if (!_fMiniCandle) {
        _fMiniCandle = { open:price, high:price, low:price, close:price,
                         period:fPeriod, ticks:1 };
      } else if (fPeriod !== _fMiniCandle.period) {
        // Nueva vela — guardar la cerrada en _fClosedCandles si bridge OFF
        if (forceOnly) {
          var fColor = _fMiniCandle.close >= _fMiniCandle.open ? 'G' : 'R';
          var fBody  = Math.abs(_fMiniCandle.close - _fMiniCandle.open);
          var fRange = _fMiniCandle.high - _fMiniCandle.low || fBody || 0.00001;
          _fClosedCandles.push({
            isG  : fColor==='G',
            force: 5,
            ticks: _fMiniCandle.ticks||0,
            body : Math.min(1, fBody/fRange),
            close: _fMiniCandle.close||0,
            open : _fMiniCandle.open||0,
            high : _fMiniCandle.high||0,
            low  : _fMiniCandle.low||0,
          });
          if (_fClosedCandles.length > 20) _fClosedCandles.shift();
          // Mostrar resultado de la vela cerrada vs predicción anterior
          _showLastCandleResult(fColor);
        }
        _fMiniCandle = { open:price, high:price, low:price, close:price,
                         period:fPeriod, ticks:1 };
        // ── RESET SIEMPRE AL INICIO DE NUEVA VELA ─────────────
        _fPrices     = [];
        _fLastPrice  = null;
        _lastPredSaved  = null;
        _lastPredForWin = null;
        _fCandlePeriod  = fPeriod;
        // Panel vuelve a neutro inmediatamente
        (function(){
          var arr=document.getElementById('cmd-next-arrow');
          var lbl=document.getElementById('cmd-next-label');
          var why=document.getElementById('cmd-next-why');
          var dbg=document.getElementById('cmd-next-dbg');
          if(!arr) return;
          arr.textContent='—'; arr.style.color='#1a1a3a';
          lbl.textContent='—'; lbl.style.color='#1a1a3a';
          why.textContent=''; why.style.color='#151525';
          if(dbg) dbg.textContent='';
        })();
      } else {
        _fMiniCandle.close = price;
        _fMiniCandle.high  = Math.max(_fMiniCandle.high, price);
        _fMiniCandle.low   = Math.min(_fMiniCandle.low, price);
        _fMiniCandle.ticks++;
      }
      _forceRawTick(price, _fMiniCandle);
    } else if (!_fEl) {
      _ensureForce();
      _forceRawTick(price, null);
    }

    // Si bridge OFF, solo procesar para el force overlay
    if (forceOnly) return;

    _allAssets[asset] = { close:price, ts:ts, bid:bid, ask:ask };
    if (!_tickTimes[asset]) _tickTimes[asset]=[];
    _tickTimes[asset].push(Date.now());
    if (_tickTimes[asset].length>20) _tickTimes[asset].shift();

    var spread = 0;
    if (bid !== null && ask !== null && ask > bid) {
      spread = ask - bid;
    } else {
      if (!_lastPrices[asset]) _lastPrices[asset]=[];
      _lastPrices[asset].push(price);
      if (_lastPrices[asset].length>5) _lastPrices[asset].shift();
      spread = _calcSpreadSynthetic(asset);
    }
    if (!_spreadHist[asset]) _spreadHist[asset]=[];
    if (spread>0) { _spreadHist[asset].push(spread); if (_spreadHist[asset].length>40) _spreadHist[asset].shift(); }

    if (_activeAsset) {
      var na=normalizeAsset(_activeAsset), nb=normalizeAsset(asset);
      if (nb!==na && !nb.includes(na) && !na.includes(nb)) return;
    }

    var period = Math.floor(ts / _tf);
    if (!_candles[asset]) {
      _candles[asset]={ open:price,high:price,low:price,close:price,
        period:period,ticks:1,firstTs:Date.now(),lastTs:Date.now(),
        realVolume:realVolume||0,realSpreadSum:spread,realSpreadCount:1 };
      // Arrancar reloj interno para este activo
      if (asset === _activeAsset || !_activeAsset) {
        _clockColor = 'G'; // neutral al inicio — se actualiza con primer tick
        _startClock(asset, _clockColor, Date.now());
      }
      return;
    }
    var c=_candles[asset];
    if (period !== c.period) {
      _closeCandle(asset, c, spread, bid, ask, realVolume);
      _candles[asset]={ open:price,high:price,low:price,close:price,
        period:period,ticks:1,firstTs:Date.now(),lastTs:Date.now(),
        realVolume:realVolume||0,realSpreadSum:spread,realSpreadCount:spread>0?1:0 };
      if (asset === _activeAsset || !_activeAsset) {
        _clockColor = 'G';
        _startClock(asset, _clockColor, Date.now());
        // Force overlay — nueva vela
        _fCandle = _candles[asset];
        _forceRawTick(price, _fCandle);
      }
    } else {
      c.close=price; c.high=Math.max(c.high,price); c.low=Math.min(c.low,price);
      c.ticks++; c.lastTs=Date.now();
      if (realVolume) c.realVolume+=realVolume;
      if (spread>0) { c.realSpreadSum+=spread; c.realSpreadCount++; }
      if (asset === _activeAsset || !_activeAsset) {
        _clockColor = c.close >= c.open ? 'G' : 'R';
        // Force overlay — tick normal con vela actualizada
        _fCandle = c;
        _forceRawTick(price, c);
      }
      _liveTick++;
      if (_liveTick >= _liveInterval) {
        _liveTick=0;
        var now2=Date.now();
        if (now2-_lastLiveSent>=800) { _lastLiveSent=now2; _sendLiveTick(asset,c,spread); }
      }
    }
  });
}



// ════════════════════════════════════════════════════════════════
// LIVE TICK
// ════════════════════════════════════════════════════════════════
function _sendLiveTick(asset, c, spread) {
  var elapsed   = Math.max(0.1,(Date.now()-c.firstTs)/1000);
  var progress  = Math.min(1.0,elapsed/_tf);
  var isGreen   = c.close >= c.open;
  var body      = Math.abs(c.close-c.open);
  var range     = c.high-c.low||body||0.00001;
  var bodyRatio = body/range;
  var tickSpeed = parseFloat((c.ticks/elapsed).toFixed(2));
  var f1p       = bodyRatio*3.5;
  var f2p       = Math.min(1.25,(c.ticks/(_tf*0.8))*1.25);
  var strPartial= parseFloat(Math.min(10,f1p+f2p).toFixed(1));
  var wickTop   = isGreen ? c.high-c.close : c.high-c.open;
  var wickBot   = isGreen ? c.open-c.low   : c.close-c.low;
  var ref       = _speedRef[asset];
  var avgSp     = ref&&ref.length ? ref.reduce(function(s,v){return s+v;},0)/ref.length : tickSpeed;
  var accel     = avgSp>0 ? parseFloat((tickSpeed/avgSp).toFixed(2)) : 1.0;

  var lt = {
    asset:asset, progress:parseFloat(progress.toFixed(2)),
    color:isGreen?'G':'R',
    open:c.open, high:c.high, low:c.low, close:c.close,
    ticks:c.ticks, tickSpeed:tickSpeed, accel:accel,
    bodyRatio:parseFloat(bodyRatio.toFixed(2)),
    wickTop:parseFloat((range>0?wickTop/range:0).toFixed(2)),
    wickBot:parseFloat((range>0?wickBot/range:0).toFixed(2)),
    rejectTop:range>0&&(wickTop/range)>0.4,
    rejectBot:range>0&&(wickBot/range)>0.4,
    strPartial:strPartial,
    elapsed:Math.round(elapsed),
    remaining:Math.max(0,Math.round(_tf-elapsed)),
  };


  // Lo siguiente solo si el bridge está activo
  if (!_enabled) return;

  _pushLiveTick(lt);
  chrome.runtime.sendMessage({ type:'live_tick', ...lt });
}

// ════════════════════════════════════════════════════════════════
// CERRAR VELA
// ════════════════════════════════════════════════════════════════
function _closeCandle(asset, c, spread, bid, ask, realVolume) {
  var color     = c.close >= c.open ? 'G' : 'R';
  var body      = Math.abs(c.close-c.open);
  var range     = c.high-c.low||body||0.00001;
  var bodyRatio = Math.min(1,body/range);
  var wickTop   = color==='G' ? c.high-c.close : c.high-c.open;
  var wickBot   = color==='G' ? c.open-c.low   : c.close-c.low;
  var wickRatio = (wickTop+wickBot)/range;
  var elapsed   = Math.max(0.1,(c.lastTs-c.firstTs)/1000);
  var tickSpeed = parseFloat((c.ticks/elapsed).toFixed(2));
  var f1=bodyRatio*3.5;
  var f2=Math.min(2.0,c.ticks/(_tf*0.8))*1.25;
  if (!_speedRef[asset]) _speedRef[asset]=[];
  _speedRef[asset].push(tickSpeed);
  if (_speedRef[asset].length>20) _speedRef[asset].shift();
  var avgSpeed=_speedRef[asset].reduce(function(s,v){return s+v;},0)/_speedRef[asset].length;
  var f3=Math.min(2.0,avgSpeed>0?tickSpeed/avgSpeed:1.0);
  var wc=color==='G' ? (wickBot>wickTop?wickBot/range:-(wickTop/range)*0.5)
                     : (wickTop>wickBot?wickTop/range:-(wickBot/range)*0.5);
  var f4=Math.max(-0.5,Math.min(1.2,wc*1.2));
  var avgSpr=_avgSpread(asset);
  var sm=avgSpr>0?(c.realSpreadCount>0?(c.realSpreadSum/c.realSpreadCount)/avgSpr:1):1;
  var f5=sm<=1.0?0.8:sm<=1.5?0.4:0.0;
  var strength=Math.max(0.1,Math.min(10.0,parseFloat((f1+f2+f3+f4+f5).toFixed(2))));
  var curSpread=c.realSpreadCount>0?c.realSpreadSum/c.realSpreadCount:spread;
  var sMult=avgSpr>0?parseFloat((curSpread/avgSpr).toFixed(2)):1;
  var session=_getSession(c.lastTs/1000);

  var minTicks=Math.max(2,Math.round(_tf*0.35));
  if (c.ticks<minTicks) { log('Descartada '+c.ticks+'/'+minTicks); return; }

  log(color+' str='+strength+' ticks='+c.ticks+' sess='+session.name);

  var strBd={ body:parseFloat(f1.toFixed(2)), ticks:parseFloat(f2.toFixed(2)),
               speed:parseFloat(f3.toFixed(2)), wick:parseFloat(f4.toFixed(2)),
               spread:parseFloat(f5.toFixed(2)) };

  _candleCount++;

  // Publicar vela cerrada al MAIN world (popup)
  _pushLastCandle({
    color:color, str:strength, asset:asset,
    open:c.open, high:c.high, low:c.low, close:c.close,
    ticks:c.ticks, spread:curSpread, spreadMult:sMult,
    strBreakdown:strBd, session:session,
  });
  _pushState();

  // Enviar al index (legacy)
  var now=Date.now();
  if (now-_lastSent>=120) {
    _lastSent=now;
    chrome.runtime.sendMessage({
      type:'candle', color:color, strength:strength,
      count:_candleCount, ts:now, asset:asset||'',
      ohlc:{ open:c.open,high:c.high,low:c.low,close:c.close,
             body:body,range:range,bodyRatio:bodyRatio,
             wickRatio:wickRatio,wickTop:wickTop,wickBottom:wickBot,
             ticks:c.ticks,tickSpeed:tickSpeed,
             spread:curSpread,spreadAvg:avgSpr,spreadMult:sMult,
             payout:_payout,strBreakdown:strBd,
             session:session,balance:_balance,openOptions:_openOptions.length },
      deal:null,
    });
  }

  // Guardar vela cerrada para separadores y comparación en el overlay
  _fClosedCandles.push({
    isG  : color==='G',
    force: parseFloat(strength)||5,
    ticks: c.ticks||0,
    body : bodyRatio||0,
    close: c.close||0,       // precio de cierre — necesario para SMA
    open : c.open||0,        // precio de apertura
    high : c.high||0,
    low  : c.low||0,
    priceCount: _fPriceGroups.length>0 ? _fPriceGroups[_fPriceGroups.length-1].length : 0
  });
  if (_fClosedCandles.length > 20) _fClosedCandles.shift();
  // Mostrar resultado de la vela cerrada vs predicción
  _showLastCandleResult(color);
  // Registrar win rate
  if (typeof _lastPredForWin !== 'undefined' && _lastPredForWin !== null && _activeAsset) {
    _recordWin(_activeAsset, _lastPredForWin, color);
  }
  // RESET al cerrar vela (bridge ON)
  _lastPredForWin = null;
  _lastPredSaved  = null;
  _fPrices        = [];
  _fLastPrice     = null;
  // Panel neutro
  (function(){
    var arr=document.getElementById('cmd-next-arrow');
    var lbl=document.getElementById('cmd-next-label');
    var why=document.getElementById('cmd-next-why');
    if(!arr) return;
    arr.textContent='—'; arr.style.color='#1a1a3a';
    lbl.textContent='—'; lbl.style.color='#1a1a3a';
    why.textContent=''; why.style.color='#151525';
  })();
  // Nuevo grupo de precios para la próxima vela
  _fPriceGroups.push([]);
  if (_fPriceGroups.length > 8) _fPriceGroups.shift();
}


// ════════════════════════════════════════════════════════════════
// PRESSURE OVERLAY — presión compra/venta en tiempo real
// Muestra los últimos N precios como delta acumulado
// Se actualiza con cada precio del WS — sin throttle
// ════════════════════════════════════════════════════════════════
// ════════════════════════════════════════════════════════════════
// FORCE OVERLAY — franja lateral derecha, vertical
// Se posiciona sobre el panel de precios de PO sin tapar velas
// ════════════════════════════════════════════════════════════════
var _fEl      = null;
var _fCanvas  = null;
var _fCtx     = null;
var _fRaf     = false;
var _fPrices  = [];
var _fCandle    = null;
var _fPrevForce = 0;
var _fThreshold     = 0.5;
var _fDragging      = false;
var _fDragOffY      = 0;
var _fLastPrice     = null;
var _fLastTs        = 0;
var _fStale         = false;
var _fClosedCandles = [];
var _fMiniCandle    = null; // mini-vela para el overlay cuando bridge está OFF
var _tickSensitivity = 'pure'; // 'pure'=85%+ | 'clear'=70%+ | 'any'=55%+ | 'streak'=solo racha
try { chrome.storage.local.get(['tick_sensitivity'], function(r){
  if(r.tick_sensitivity) _tickSensitivity = r.tick_sensitivity;
}); } catch(e){}
var _predLog        = [];   // historial de predicciones [{ts,signal,dir,score,sigs,result,candle}]
var _lastPredSaved  = null; // última predicción guardada esperando resultado
var _lastPredForWin = null; // compatibilidad legacy
var _fPriceGroups   = [[]];
var _fBars = 15;
var _fMarkerX    = 0.5;
var _fDragMarker = false;
var _fDragMarker = false;
var _fCollapsed  = true; // ocultar gráfico/sentimiento por defecto

// Load threshold from storage
try { chrome.storage.local.get(['force_threshold','force_bars','force_collapsed'], function(r) {
  if (r.force_threshold != null) _fThreshold = r.force_threshold;
  if (r.force_bars) _fBars = r.force_bars;
  if (r.force_marker != null) _fMarkerX = r.force_marker;
  if (r.force_collapsed != null) _fCollapsed = r.force_collapsed;
  // Aplicar tamaño inicial según estado
  if (_fEl) _applyCollapsedSize();
}); } catch(e2) {}

// ════════════════════════════════════════════════════════════════
// PREDICTION LOG — registro de predicciones y resultados
// ════════════════════════════════════════════════════════════════
function _showLastCandleResult(actualColor) {
  // Mostrar en el panel si la predicción anterior fue correcta
  var lastEl = document.getElementById('cmd-next-last');
  if (!lastEl) return;
  var isGreen = actualColor === 'G';
  var icon    = isGreen ? '▲' : '▼';
  var col     = isGreen ? '#00cc44' : '#cc2233';

  // Comparar con predicción guardada
  if (_lastPredSaved && _lastPredSaved.result === 'pending') {
    var hit = (_lastPredSaved.dir === actualColor);
    _lastPredSaved.result = hit ? 'win' : 'loss';
    _lastPredSaved.actual = actualColor;
    var resIcon = hit ? '✓' : '✗';
    var resCol  = hit ? '#00e676' : '#ff4444';
    lastEl.innerHTML =
      '<span style="color:'+col+'">'+icon+'</span>'+
      ' vela '+( isGreen?'verde':'roja')+
      ' <span style="color:'+resCol+';font-weight:bold">'+resIcon+'</span>';
    lastEl.style.color = resCol+'88';
    _updatePredPanel();
  } else {
    lastEl.innerHTML = '<span style="color:'+col+'">'+icon+'</span> vela '+(isGreen?'verde':'roja');
    lastEl.style.color = '#2a2a3a';
  }
}

function _showLastCandleResult(actualColor) {
  // Update prediction result in log
  if (_lastPredSaved && _lastPredSaved.result === 'pending') {
    var hit = (_lastPredSaved.dir === actualColor);
    _lastPredSaved.result = hit ? 'win' : 'loss';
    _lastPredSaved.actual = actualColor;
    _updatePredPanel();
    // Flash the header badge
    var badge = document.getElementById('cmd-acc-badge');
    if(badge){
      badge.style.color = hit ? '#00e676' : '#ff4444';
      setTimeout(function(){ _updatePredPanel(); }, 1500);
    }
  }
}

function _recordWin(asset, predDir, actualColor) {
  // predDir: 'G' o 'R', actualColor: 'G' o 'R'
  if (!predDir || !actualColor) return;
  var hit = predDir === actualColor;
  if (_lastPredSaved) {
    _lastPredSaved.result = hit ? 'win' : 'loss';
    _lastPredSaved.actual = actualColor;
  }
  // Guardar en log (máx 50 entradas)
  if (_predLog.length > 50) _predLog.shift();
  // Mostrar indicador visual en panel
  _updatePredPanel();
}

function _savePrediction(signal, dir, score, sigs, candle) {
  var cleanScore = (typeof score === 'number' && !isNaN(score)) ? score : 0;
  // Capturar contexto completo del activo en este momento
  var cc = _fClosedCandles;
  var streak=0;
  if(cc.length>0){ for(var si=cc.length-1;si>=0&&cc[si].isG===cc[cc.length-1].isG;si--) streak++; }
  var lastForce = cc.length>0 ? (cc[cc.length-1].force||5) : 5;
  var lastBody  = cc.length>0 ? (cc[cc.length-1].body||0) : 0;
  // Patrón de las últimas 5 velas (ej: "GRRGG")
  var pattern = cc.slice(-5).map(function(c){return c.isG?'G':'R';}).join('');

  var entry = {
    ts      : Date.now(),
    signal  : signal,
    dir     : dir,
    score   : Math.round(cleanScore*100),
    sigs    : sigs.slice(0,5).join('·'),
    result  : 'pending',
    actual  : null,
    // Contexto del activo
    streak  : streak,
    force   : Math.round(lastForce*10)/10,
    body    : Math.round(lastBody*100),
    pattern : pattern,
    ticks   : _fPrices.length,
    // Vela actual al momento de la predicción
    candle  : candle ? {
      o: Math.round(candle.open*10000)/10000,
      c: Math.round(candle.close*10000)/10000,
      h: Math.round(candle.high*10000)/10000,
      l: Math.round(candle.low*10000)/10000
    } : null
  };
  if(_predLog.length >= 100) _predLog.shift();
  _predLog.push(entry);
  _lastPredSaved = entry;
  _lastPredForWin = dir;
}

function _updatePredPanel() {
  // Calcular stats del log
  var wins=0, losses=0, total=0;
  _predLog.forEach(function(e){
    if(e.result==='win'){wins++;total++;}
    else if(e.result==='loss'){losses++;total++;}
  });
  var pct = total>0 ? Math.round(wins/total*100) : 0;
  // Actualizar badge en header
  var badge = document.getElementById('cmd-acc-badge');
  if(badge){
    badge.textContent = total>0 ? (pct+'%·'+total) : '';
    badge.style.color = pct>=60?'#00e676':pct>=45?'#ffa500':'#ff4444';
  }
}

function _showLog() {
  var logEl = document.getElementById('cmd-log-panel');
  if(logEl){ logEl.parentNode.removeChild(logEl); return; }

  // ── CALCULAR ESTADÍSTICAS ──────────────────────────────────
  var wins=0, losses=0, pending=0;
  var bySignal = { reversal:{w:0,l:0}, trend:{w:0,l:0},
                   continuation:{w:0,l:0}, impulse:{w:0,l:0}, spike:{w:0,l:0} };
  var byStreak = {}; // {1:{w,l}, 2:{w,l}, ...}
  var byForce  = { low:{w:0,l:0}, mid:{w:0,l:0}, high:{w:0,l:0} };
  var patterns  = {}; // patrón → {w,l}

  _predLog.forEach(function(e){
    var isW = e.result==='win', isL = e.result==='loss';
    if(isW) wins++; else if(isL) losses++;
    if(e.result==='pending'){ pending++; return; }
    // Por tipo de señal
    var sig = e.signal||'trend';
    if(bySignal[sig]){ if(isW)bySignal[sig].w++; else bySignal[sig].l++; }
    // Por racha
    var sk = Math.min(e.streak||1, 5);
    if(!byStreak[sk]) byStreak[sk]={w:0,l:0};
    if(isW) byStreak[sk].w++; else byStreak[sk].l++;
    // Por fuerza de la vela
    var f = e.force||5;
    var fk = f<3.5?'low':f<6.5?'mid':'high';
    if(isW) byForce[fk].w++; else byForce[fk].l++;
    // Por patrón
    if(e.pattern){
      if(!patterns[e.pattern]) patterns[e.pattern]={w:0,l:0};
      if(isW) patterns[e.pattern].w++; else patterns[e.pattern].l++;
    }
  });

  var total = wins+losses;
  var pct   = total>0 ? Math.round(wins/total*100) : 0;
  var pctCol= pct>=60?'#00e676':pct>=45?'#ffa500':'#ff4444';

  // ── PANEL ─────────────────────────────────────────────────
  var panel = document.createElement('div');
  panel.id = 'cmd-log-panel';
  panel.style.cssText = 'position:fixed;right:210px;bottom:8px;width:300px;max-height:480px;'+
    'background:#050510;border:1px solid #1a1a3a;border-radius:8px;z-index:2147483647;'+
    'font-family:monospace;display:flex;flex-direction:column;'+
    'box-shadow:0 4px 24px rgba(0,0,0,.95)';

  // Header
  var hdr = document.createElement('div');
  hdr.style.cssText='background:#080820;padding:5px 10px;display:flex;align-items:center;'+
    'border-bottom:1px solid #1a1a3a;cursor:move;flex-shrink:0;border-radius:8px 8px 0 0';
  hdr.innerHTML=
    '<span style="color:#18ffff;font-size:7px;letter-spacing:.12em">ANÁLISIS OTC</span>'+
    '<span style="flex:1"></span>'+
    '<span style="font-size:8px;font-weight:bold;color:'+pctCol+'">'+
    (total>0?(wins+'/'+total+' · '+pct+'%'):'sin datos')+
    '</span>'+
    '<span style="color:#333;font-size:11px;margin-left:10px;cursor:pointer;padding:0 4px" '+
    'id="cmd-log-close">✕</span>';
  panel.appendChild(hdr);

  // Tabs
  var tabBar = document.createElement('div');
  tabBar.style.cssText='display:flex;background:#06060f;border-bottom:1px solid #111;flex-shrink:0';
  var tabs = [{id:'stats',lbl:'STATS'},{id:'log',lbl:'LOG'},{id:'patron',lbl:'PATRÓN'}];
  var activeTab = 'stats';
  tabs.forEach(function(t){
    var tb = document.createElement('span');
    tb.dataset.tab = t.id;
    tb.style.cssText='padding:4px 10px;font-size:6px;cursor:pointer;letter-spacing:.08em;'+
      'color:'+(t.id===activeTab?'#18ffff':'#333')+';'+
      'border-bottom:'+(t.id===activeTab?'1px solid #18ffff':'1px solid transparent');
    tb.textContent = t.lbl;
    tb.addEventListener('click',function(){
      activeTab = t.id;
      tabBar.querySelectorAll('span').forEach(function(s){
        var isAct = s.dataset.tab===activeTab;
        s.style.color = isAct?'#18ffff':'#333';
        s.style.borderBottom = isAct?'1px solid #18ffff':'1px solid transparent';
      });
      renderTab(activeTab);
    });
    tabBar.appendChild(tb);
  });
  panel.appendChild(tabBar);

  // Content area
  var content = document.createElement('div');
  content.id = 'cmd-log-content';
  content.style.cssText='overflow-y:auto;flex:1;padding:6px';
  panel.appendChild(content);

  function pctStr(w,l){
    var t=w+l; return t>0?Math.round(w/t*100)+'%·'+t:'--';
  }
  function pctColor(w,l){
    var t=w+l; if(!t) return '#333';
    var p=w/t; return p>=0.6?'#00e676':p>=0.45?'#ffa500':'#ff4444';
  }
  function row(label, val, col){
    return '<div style="display:flex;justify-content:space-between;padding:2px 4px;'+
      'border-bottom:1px solid #0a0a18">'+
      '<span style="color:#444;font-size:6px">'+label+'</span>'+
      '<span style="color:'+(col||'#666')+';font-size:6px;font-weight:bold">'+val+'</span></div>';
  }

  function renderTab(tab){
    var c = document.getElementById('cmd-log-content');
    if(!c) return;
    c.innerHTML='';

    if(tab==='stats'){
      // Resumen general
      var html='<div style="color:#18ffff;font-size:6px;padding:3px 4px;margin-bottom:3px;'+
        'letter-spacing:.08em;border-bottom:1px solid #1a1a3a">RESUMEN GENERAL</div>';
      html+=row('Total predicciones', total+(pending?' (+'+pending+' pend)':''), '#666');
      html+=row('Aciertos', wins+'/'+total+' ('+pct+'%)', pctColor(wins,losses));
      html+=row('Datos desde', total>0?(function(){var d=new Date(_predLog[0].ts);return d.getHours()+':'+String(d.getMinutes()).padStart(2,'0');}()):'--', '#444');

      html+='<div style="color:#18ffff;font-size:6px;padding:3px 4px;margin:4px 0 3px;'+
        'letter-spacing:.08em;border-bottom:1px solid #1a1a3a">POR TIPO DE SEÑAL</div>';
      var sigNames = {reversal:'REVERSIÓN',trend:'TENDENCIA',continuation:'CONTINÚA',impulse:'IMPULSO',spike:'SPIKE'};
      Object.keys(bySignal).forEach(function(sig){
        var s=bySignal[sig]; var t2=s.w+s.l;
        if(t2>0) html+=row(sigNames[sig]||sig, pctStr(s.w,s.l), pctColor(s.w,s.l));
      });

      html+='<div style="color:#18ffff;font-size:6px;padding:3px 4px;margin:4px 0 3px;'+
        'letter-spacing:.08em;border-bottom:1px solid #1a1a3a">POR RACHA DE VELAS</div>';
      [1,2,3,4,5].forEach(function(sk){
        var s=byStreak[sk]; if(!s) return;
        var t2=s.w+s.l; if(!t2) return;
        html+=row(sk+(sk>=5?'+ velas iguales':' vela'+( sk>1?'s':'')+' iguales'),
          pctStr(s.w,s.l), pctColor(s.w,s.l));
      });

      html+='<div style="color:#18ffff;font-size:6px;padding:3px 4px;margin:4px 0 3px;'+
        'letter-spacing:.08em;border-bottom:1px solid #1a1a3a">POR FUERZA DE VELA</div>';
      html+=row('Vela débil (force<3.5)',   pctStr(byForce.low.w,byForce.low.l),  pctColor(byForce.low.w,byForce.low.l));
      html+=row('Vela media (3.5-6.5)',     pctStr(byForce.mid.w,byForce.mid.l),  pctColor(byForce.mid.w,byForce.mid.l));
      html+=row('Vela fuerte (force>6.5)',  pctStr(byForce.high.w,byForce.high.l),pctColor(byForce.high.w,byForce.high.l));

      // Mejor y peor señal
      var best=null, worst=null, bestP=0, worstP=1;
      Object.keys(bySignal).forEach(function(sig){
        var s=bySignal[sig]; var t2=s.w+s.l; if(t2<3) return;
        var p=s.w/t2;
        if(p>bestP){bestP=p;best=sig;}
        if(p<worstP){worstP=p;worst=sig;}
      });
      if(best||worst){
        html+='<div style="color:#18ffff;font-size:6px;padding:3px 4px;margin:4px 0 3px;'+
          'letter-spacing:.08em;border-bottom:1px solid #1a1a3a">CONCLUSIÓN</div>';
        if(best) html+=row('✓ Mejor señal', (sigNames[best]||best)+' '+Math.round(bestP*100)+'%', '#00e676');
        if(worst) html+=row('✗ Peor señal',  (sigNames[worst]||worst)+' '+Math.round(worstP*100)+'%', '#ff4444');
      }
      c.innerHTML=html;

    } else if(tab==='log'){
      if(_predLog.length===0){
        c.innerHTML='<div style="color:#333;font-size:7px;padding:15px;text-align:center">Sin datos aún</div>';
        return;
      }
      var entries=_predLog.slice().reverse().slice(0,40);
      entries.forEach(function(e){
        var isW=e.result==='win', isL=e.result==='loss';
        var d=new Date(e.ts);
        var time=d.getHours()+':'+String(d.getMinutes()).padStart(2,'0')+':'+String(d.getSeconds()).padStart(2,'0');
        var bg=isW?'rgba(0,80,30,.35)':isL?'rgba(80,0,20,.35)':'rgba(20,20,40,.4)';
        var rIcon=isW?'✓':isL?'✗':e.result==='pending'?'…':'?';
        var rCol=isW?'#00e676':isL?'#ff4444':'#555';
        var dCol=e.dir==='G'?'#00e676':'#ff4444';
      var sigLabel = e.signal==='align'?'ALN':e.signal==='reversal'?'REV':
                    e.signal==='continuation'?'CONT':e.signal==='impulse'?'IMP':
                    e.signal==='trend'?'TND':e.signal==='spike'?'SPK':'---';
                e.signal==='continuation'?'CON':e.signal==='impulse'?'IMP':'SPK';
        var r=document.createElement('div');
        r.style.cssText='background:'+bg+';border-radius:3px;padding:3px 5px;margin-bottom:2px';
        // Línea 1: hora, tipo, dirección, resultado
        r.innerHTML=
          '<div style="display:flex;align-items:center;gap:3px">'+
          '<span style="color:#444;font-size:5px;min-width:36px">'+time+'</span>'+
          '<span style="color:'+dCol+';font-size:6px;font-weight:bold;min-width:20px">'+sig+'</span>'+
          '<span style="color:'+dCol+';font-size:10px;font-weight:bold">'+( e.dir==='G'?'▲':'▼')+'</span>'+
          '<span style="color:#555;font-size:5px;flex:1">'+( e.streak?e.streak+'v ':'')+(e.pattern||'')+'</span>'+
          '<span style="color:#555;font-size:5px;min-width:22px">F'+(e.force||'?')+'</span>'+
          '<span style="color:'+rCol+';font-size:11px;font-weight:bold">'+rIcon+'</span>'+
          '</div>'+
          // Línea 2: señales detectadas
          '<div style="color:#333;font-size:5px;padding-left:36px;margin-top:1px">'+
          (e.sigs||'')+( e.score>0?' · '+e.score+'%':'')+
          '</div>';
        c.appendChild(r);
      });

    } else if(tab==='patron'){
      // Análisis de patrones de velas
      var html2='<div style="color:#18ffff;font-size:6px;padding:3px 4px;margin-bottom:3px;'+
        'letter-spacing:.08em;border-bottom:1px solid #1a1a3a">PATRONES MÁS COMUNES</div>';

      // Ordenar patrones por frecuencia
      var patArr=[];
      Object.keys(patterns).forEach(function(p){
        var s=patterns[p]; var t2=s.w+s.l;
        if(t2>=2) patArr.push({p:p,w:s.w,l:s.l,t:t2});
      });
      patArr.sort(function(a,b){return b.t-a.t;});

      if(patArr.length===0){
        html2+='<div style="color:#333;font-size:6px;padding:10px;text-align:center">Necesitas más señales para ver patrones</div>';
      } else {
        patArr.slice(0,12).forEach(function(pt){
          var pct2=Math.round(pt.w/pt.t*100);
          var col2=pct2>=65?'#00e676':pct2>=45?'#ffa500':'#ff4444';
          // Colorear cada vela del patrón
          var patHtml=pt.p.split('').map(function(ch){
            return '<span style="color:'+(ch==='G'?'#00cc44':'#cc2233')+'">'+ch+'</span>';
          }).join('');
          html2+='<div style="display:flex;align-items:center;padding:2px 4px;border-bottom:1px solid #0a0a18">'+
            '<span style="font-size:8px;min-width:60px;letter-spacing:1px">'+patHtml+'</span>'+
            '<span style="flex:1;color:#333;font-size:5px">'+pt.t+' veces</span>'+
            '<span style="color:'+col2+';font-size:6px;font-weight:bold">'+pct2+'%</span>'+
            '</div>';
        });
        // Recomendación basada en patrones
        var bestPat = patArr.filter(function(p){return p.t>=3;})
                            .sort(function(a,b){return (b.w/b.t)-(a.w/a.t);})[0];
        var worstPat= patArr.filter(function(p){return p.t>=3;})
                            .sort(function(a,b){return (a.w/a.t)-(b.w/b.t);})[0];
        if(bestPat){
          html2+='<div style="margin-top:6px;padding:4px;background:rgba(0,60,20,.3);border-radius:4px">'+
            '<div style="color:#00e676;font-size:6px;margin-bottom:2px">✓ Mejor patrón para entrar:</div>'+
            '<div style="font-size:7px">'+bestPat.p.split('').map(function(ch){
              return '<span style="color:'+(ch==='G'?'#00cc44':'#cc2233')+'">'+ch+'</span>';
            }).join('')+' → '+Math.round(bestPat.w/bestPat.t*100)+'% acierto</div>'+
            '</div>';
        }
        if(worstPat && worstPat!==bestPat){
          html2+='<div style="margin-top:4px;padding:4px;background:rgba(60,0,20,.3);border-radius:4px">'+
            '<div style="color:#ff4444;font-size:6px;margin-bottom:2px">✗ Evitar entrar con:</div>'+
            '<div style="font-size:7px">'+worstPat.p.split('').map(function(ch){
              return '<span style="color:'+(ch==='G'?'#00cc44':'#cc2233')+'">'+ch+'</span>';
            }).join('')+' → '+Math.round(worstPat.w/worstPat.t*100)+'% acierto</div>'+
            '</div>';
        }
      }
      c.innerHTML=html2;
    }
  }

  renderTab('stats');
  document.body.appendChild(panel);

  var closeBtn=panel.querySelector('#cmd-log-close');
  if(closeBtn) closeBtn.addEventListener('click',function(){
    if(panel.parentNode) panel.parentNode.removeChild(panel);
  });

  // Drag
  var ldx=false,ldsx=0,ldsy=0,ldr=0,ldb=0;
  hdr.addEventListener('mousedown',function(e){
    ldx=true;ldsx=e.clientX;ldsy=e.clientY;
    ldr=parseInt(panel.style.right)||210;ldb=parseInt(panel.style.bottom)||8;
    e.preventDefault();
  });
  document.addEventListener('mousemove',function(e){
    if(!ldx)return;
    panel.style.right=Math.max(0,ldr-(e.clientX-ldsx))+'px';
    panel.style.bottom=Math.max(0,ldb-(e.clientY-ldsy))+'px';
  });
  document.addEventListener('mouseup',function(){ldx=false;});
}

function _applyCollapsedSize() {
  if (!_fEl) return;
  var signal  = _fEl.querySelector('#cmd-fsignal');
  var canvas  = _fEl.querySelector('#cmd-fcanvas');
  var advCv   = _fEl.querySelector('#cmd-adv-canvas');
  var slider  = _fEl.querySelector('#cmd-fslider');
  var btn     = _fEl.querySelector('#cmd-fexpand');
  if (_fCollapsed) {
    _fEl.style.height = '120px';
    // básico: mostrar señal DOM, ocultar canvas
    if (signal) signal.style.display = 'flex';
    if (canvas) canvas.style.display = 'none';
    if (advCv)  advCv.style.display  = 'none';
    if (slider) slider.style.display = 'none';
    if (btn) btn.textContent = '▼';
  } else {
    _fEl.style.height = '';
    // básico: ocultar señal DOM (el canvas ya la pinta), mostrar canvas
    if (signal) signal.style.display = 'none';
    if (canvas) canvas.style.display = 'block';
    if (advCv)  advCv.style.display  = 'block';
    if (slider) slider.style.display = 'flex';
    if (btn) btn.textContent = '▲';
  }
  if (!_fRaf) { _fRaf=true; requestAnimationFrame(_forceDraw); }
}

function _ensureForce() {
  if (_fEl) return;
  var _old = document.getElementById('cmd-rev');
  if (_old) _old.parentNode.removeChild(_old);
  var _oldNp = document.getElementById('cmd-next');
  if (_oldNp) _oldNp.parentNode.removeChild(_oldNp);
  _fEl = null; _fCanvas = null; _fCtx = null;

  // ── PANEL ÚNICO CMD·AI ──────────────────────────────────────
  var el = document.createElement('div');
  el.id = 'cmd-rev';
  el.style.cssText = [
    'position:fixed','right:8px','bottom:8px',
    'width:170px','height:280px',
    'background:#03030a',
    'border:1px solid #1a1a2a',
    'border-radius:10px',
    'z-index:2147483647',
    'display:flex','flex-direction:column',
    'font-family:monospace',
    'box-shadow:0 6px 30px rgba(0,0,0,.9)',
    'user-select:none','overflow:hidden'
  ].join(';');

  // Header
  var hdr = document.createElement('div');
  hdr.id = 'cmd-rev-hdr';
  hdr.style.cssText = 'height:28px;background:#06060f;display:flex;align-items:center;'+
    'padding:0 10px;cursor:move;border-bottom:1px solid #111;flex-shrink:0;gap:6px';
  hdr.innerHTML =
    '<span style="color:#333;font-size:7px;letter-spacing:.15em;font-weight:bold">CMD·AI</span>'+
    '<span style="flex:1"></span>'+
    '<span id="cmd-acc-badge" style="font-size:6px;color:#333;cursor:pointer"></span>'+
    '<span id="cmd-log-btn" style="font-size:6px;color:#1a2a1a;cursor:pointer;padding:1px 5px;'+
      'border:1px solid #1a2a1a;border-radius:3px">LOG</span>';
  el.appendChild(hdr);

  // Selector de sensibilidad
  var selBar = document.createElement('div');
  selBar.id = 'cmd-sel-bar';
  selBar.style.cssText = 'display:flex;background:#050510;border-bottom:1px solid #0d0d1a;flex-shrink:0';
  var modes = [
    {k:'pure',   l:'████', t:'Ticks >85%'},
    {k:'clear',  l:'██',   t:'Ticks >70%'},
    {k:'any',    l:'▬',    t:'Ticks >55%'},
    {k:'streak', l:'~',    t:'Solo racha'}
  ];
  modes.forEach(function(m){
    var btn = document.createElement('div');
    btn.id = 'cmd-sel-'+m.k;
    btn.title = m.t;
    btn.style.cssText = 'flex:1;text-align:center;padding:4px 0;font-size:7px;cursor:pointer;'+
      'color:#222;border-right:1px solid #0d0d1a;transition:all .2s';
    btn.textContent = m.l;
    btn.addEventListener('click', function(){
      _tickSensitivity = m.k;
      try{ chrome.storage.local.set({tick_sensitivity:m.k}); }catch(e){}
      _updateSelBar();
      if(!_fRaf){_fRaf=true;requestAnimationFrame(_forceDraw);}
    });
    selBar.appendChild(btn);
  });
  el.appendChild(selBar);

  // Canvas principal
  var cv = document.createElement('canvas');
  cv.id = 'cmd-rev-cv';
  cv.style.cssText = 'display:block;flex:1';
  el.appendChild(cv);

  // Resize handle
  var rz = document.createElement('div');
  rz.style.cssText = 'position:absolute;right:0;bottom:0;width:14px;height:14px;'+
    'cursor:se-resize;background:linear-gradient(135deg,transparent 50%,#1a1a2a 50%)';
  el.appendChild(rz);

  document.body.appendChild(el);
  _fEl = el; _fCanvas = cv; _fCtx = cv.getContext('2d');

  function _updateSelBar(){
    modes.forEach(function(m){
      var b = document.getElementById('cmd-sel-'+m.k);
      if(!b) return;
      if(m.k === _tickSensitivity){
        b.style.color = '#00e676';
        b.style.background = 'rgba(0,200,80,.08)';
      } else {
        b.style.color = '#222';
        b.style.background = 'transparent';
      }
    });
  }
  setTimeout(_updateSelBar, 100);

  // Wire LOG button
  setTimeout(function(){
    var lb = document.getElementById('cmd-log-btn');
    if(lb) lb.addEventListener('click',function(e){e.stopPropagation();_showLog();});
    var ab = document.getElementById('cmd-acc-badge');
    if(ab) ab.addEventListener('click',function(e){e.stopPropagation();_showLog();});
  }, 100);

  console.log('%c CMD·AI v7 ', 'background:#00e676;color:#000;font-size:11px');

  function _resize(){
    cv.width  = el.offsetWidth;
    cv.height = el.offsetHeight - 28 - 22;
    if(!_fRaf){_fRaf=true;requestAnimationFrame(_forceDraw);}
  }
  setTimeout(_resize, 60);

  try { chrome.storage.local.get(['fpos'], function(r){
    if(r.fpos){
      if(r.fpos.r) el.style.right  = r.fpos.r+'px';
      if(r.fpos.b) el.style.bottom = r.fpos.b+'px';
      if(r.fpos.w) el.style.width  = r.fpos.w+'px';
      if(r.fpos.h) el.style.height = r.fpos.h+'px';
    }
    setTimeout(_resize,60);
  }); } catch(e){}

  function _savePos(){
    try{ chrome.storage.local.set({fpos:{
      r:parseInt(el.style.right)||8, b:parseInt(el.style.bottom)||8,
      w:el.offsetWidth, h:el.offsetHeight
    }}); }catch(e){}
  }

  // Drag
  var _dx=false,_dsx=0,_dsy=0,_dr=0,_db=0;
  hdr.addEventListener('mousedown',function(e){
    _dx=true;_dsx=e.clientX;_dsy=e.clientY;
    _dr=parseInt(el.style.right)||8;_db=parseInt(el.style.bottom)||8;
    e.preventDefault();
  });
  document.addEventListener('mousemove',function(e){
    if(!_dx)return;
    el.style.right =Math.max(0,_dr-(e.clientX-_dsx))+'px';
    el.style.bottom=Math.max(0,_db-(e.clientY-_dsy))+'px';
    _resize();
  });
  document.addEventListener('mouseup',function(){
    if(!_dx)return;_dx=false;_savePos();
  });

  // Resize corner
  var _rx=false,_rsx=0,_rsy=0,_rw=0,_rh=0;
  rz.addEventListener('mousedown',function(e){
    _rx=true;_rsx=e.clientX;_rsy=e.clientY;
    _rw=el.offsetWidth;_rh=el.offsetHeight;
    e.preventDefault();e.stopPropagation();
  });
  document.addEventListener('mousemove',function(e){
    if(!_rx)return;
    el.style.width =Math.max(140,_rw+(e.clientX-_rsx))+'px';
    el.style.height=Math.max(160,_rh+(e.clientY-_rsy))+'px';
    _resize();
  });
  document.addEventListener('mouseup',function(){
    if(!_rx)return;_rx=false;_savePos();
  });

  // Watchdog
  setInterval(function(){
    if(!_fEl||!_fCanvas||!_fCtx)return;
    var expH = el.offsetHeight-28-22;
    if(cv.width!==el.offsetWidth||cv.height!==expH) _resize();
    if(!_fRaf){_fRaf=true;requestAnimationFrame(_forceDraw);}
  },200);
}

var _fTab = 'actual'; // 'actual' | 'velas'

function _drawActual(ctx, W, H) {
  var cc=_fClosedCandles, prices=_fPrices, n=prices.length, c=_fCandle;
  var cx=W/2;
  ctx.textAlign='center';

  // Fondo
  ctx.fillStyle='#03030a'; ctx.fillRect(0,0,W,H);

  if(cc.length<2||n<2){
    ctx.fillStyle='rgba(255,255,255,.08)'; ctx.font='7px monospace';
    ctx.fillText('esperando datos...', cx, H/2);
    ctx.fillStyle='rgba(255,255,255,.04)'; ctx.font='6px monospace';
    ctx.fillText(cc.length+'v · '+n+'t', cx, H/2+14);
    return;
  }

  // ── ANTI-STALE ───────────────────────────────────────────────
  if(_lastPredSaved && _lastPredSaved.result==='pending' && cc.length>=2){
    var lc1 = cc[cc.length-1].isG?'G':'R';
    var lc2 = cc[cc.length-2].isG?'G':'R';
    if(lc1!==_lastPredSaved.dir && lc2!==_lastPredSaved.dir){
      _lastPredSaved.result='loss'; _lastPredSaved=null;
    }
  }

  // ── DATOS BASE ───────────────────────────────────────────────
  var prevDir = cc[cc.length-1].isG;
  var streak=0;
  for(var i=cc.length-1;i>=0&&cc[i].isG===prevDir;i--) streak++;

  // ── TICKS — señal primaria ───────────────────────────────────
  var upT=0,dnT=0,netMove=0;
  for(var j=1;j<n;j++){
    var dj=prices[j]-prices[j-1];
    if(dj>0){upT++;netMove+=dj;} else if(dj<0){dnT++;netMove+=dj;}
  }
  var totalMoves=upT+dnT;
  var tickDir   = totalMoves<3 ? prevDir : netMove>0;
  var tickCons  = totalMoves>0 ? Math.max(upT,dnT)/totalMoves : 0.5;

  // Últimos 3 ticks confirman?
  var l3=0; for(var li=Math.max(1,n-3);li<n;li++) l3+=prices[li]-prices[li-1];
  var l3confirm = l3!==0 && (l3>0)===tickDir;

  // Aceleración
  var mid=Math.floor(n/2), fh=0, sh=0;
  for(var fi=1;fi<mid;fi++) fh+=prices[fi]-prices[fi-1];
  for(var si=mid;si<n;si++) sh+=prices[si]-prices[si-1];
  var accel = Math.abs(sh)>Math.abs(fh)*1.3 && (sh>0)===(fh>0||fh===0);

  var tickFlow = tickCons>=0.85?'pure': tickCons>=0.70?'clear':
                 tickCons>=0.55?'mixed':'noise';

  // ── SPIKE ────────────────────────────────────────────────────
  var isSpike=false, spikeDir=null;
  if(n>=4){
    var avgM=0; for(var si2=1;si2<n;si2++) avgM+=Math.abs(prices[si2]-prices[si2-1]);
    avgM/=(n-1);
    for(var si3=Math.max(1,n-3);si3<n;si3++){
      var sm=prices[si3]-prices[si3-1];
      if(avgM>0&&Math.abs(sm)>avgM*3){isSpike=true;spikeDir=sm>0;break;}
    }
  }

  // ── HISTORIAL OTC: probabilidad real de reversión ────────────
  var revProb=0.50;
  if(cc.length>=8){
    var ss={1:{r:0,c:0},2:{r:0,c:0},3:{r:0,c:0},4:{r:0,c:0},'5+':{r:0,c:0}};
    for(var hi=1;hi<cc.length-1;hi++){
      var hs=1; for(var hj=hi-1;hj>=0&&cc[hj].isG===cc[hi].isG;hj--) hs++;
      var hk=hs>=5?'5+':String(Math.min(4,hs));
      if(cc[hi+1].isG!==cc[hi].isG) ss[hk].r++; else ss[hk].c++;
    }
    var sk=streak>=5?'5+':String(Math.min(4,streak));
    var st=ss[sk], stT=st.r+st.c;
    revProb = stT>=3 ? st.r/stT : streak>=4?0.65:streak>=3?0.58:streak>=2?0.52:0.50;
  } else {
    revProb=streak>=4?0.65:streak>=3?0.58:streak>=2?0.52:0.50;
  }

  // Ajuste por ticks
  var ticksContra=tickDir!==prevDir&&tickCons>0.58;
  var ticksWith  =tickDir===prevDir&&tickCons>0.65;
  if(ticksContra) revProb=Math.min(0.90,revProb+0.12);
  if(ticksWith)   revProb=Math.max(0.30,revProb-0.15);

  // Agotamiento
  var lastBody=cc[cc.length-1].body||0, lastForce=cc[cc.length-1].force||5;
  var exhaustion=lastBody>0.65&&lastForce>6.5;
  var forceDrop=cc.length>=2&&(cc[cc.length-2].force-lastForce)>1.5;
  if(exhaustion) revProb=Math.min(0.85,revProb+0.10);
  if(forceDrop)  revProb=Math.min(0.82,revProb+0.07);

  var isDoji   =lastBody<0.20;
  var altCount =0;
  for(var ai=cc.length-1;ai>0&&ai>cc.length-5;ai--)
    if(cc[ai].isG!==cc[ai-1].isG) altCount++;
  var isLateral=altCount>=3;

  // ── PATRÓN: EQUILIBRIO FORZADO ───────────────────────────────
  // El generador OTC mantiene balance ~50% G/R en 10 velas
  // Desequilibrio 7+/10 = compensación inminente
  var balLabel='';
  if(cc.length>=6){
    var win10=cc.slice(-10), gC=0;
    win10.forEach(function(v){if(v.isG)gC++;});
    var rC=win10.length-gC, g10r=gC/win10.length;
    if(g10r>=0.70){
      // Cuánto más desequilibrado, más fuerte la señal
      var balExtra = g10r>=0.80 ? 0.20 : 0.15;
      revProb=Math.min(0.93,revProb+(prevDir?balExtra:-0.05));
      balLabel=gC+'/'+win10.length+'▲→↓';
    } else if(g10r<=0.30){
      var balExtra2 = g10r<=0.20 ? 0.20 : 0.15;
      revProb=Math.min(0.93,revProb+(!prevDir?balExtra2:-0.05));
      balLabel=rC+'/'+win10.length+'▼→↑';
    }
  }

  // ── PATRÓN: FUERZA DE CORRECCIÓN ─────────────────────────────
  // OTC confirmado: velas correctoras son más fuertes que las de tendencia
  // Si la última vela contraria fue más fuerte que el promedio de la racha
  // = el generador tiene más energía correctora = más reversiones vienen
  var corrLabel='';
  if(cc.length>=4 && streak>=3){
    // Fuerza promedio de velas en la racha actual
    var streakForces=cc.slice(-streak).map(function(v){return v.force||5;});
    var avgStreakForce=streakForces.reduce(function(a,b){return a+b;},0)/streakForces.length;
    // Fuerza de la última vela contraria (antes de la racha)
    var lastOpposite=streak<cc.length ? cc[cc.length-streak-1] : null;
    if(lastOpposite && (lastOpposite.force||5) > avgStreakForce*1.1){
      // La última corrección fue más fuerte que la tendencia actual
      revProb=Math.min(0.90, revProb+0.08);
      corrLabel='F↑corr';
    }
  }

  // ── PATRÓN: CUÑA (body decreciente) ──────────────────────────
  // 3 velas misma dirección con body bajando = agotamiento real
  var wedgeLabel='';
  if(cc.length>=3 && streak>=3){
    var wb1=cc[cc.length-3].body||0;
    var wb2=cc[cc.length-2].body||0;
    var wb3=cc[cc.length-1].body||0;
    if(wb1>wb2 && wb2>wb3 && wb1>0.22){
      revProb=Math.min(0.90,revProb+0.12);
      wedgeLabel='cuña';
    }
  }

  // ── PATRÓN: VELAS PEQUEÑAS → GRANDE CONTRARIA ────────────────
  // 2-3 velas pequeñas consecutivas = el generador acumula deuda
  var smallLabel='';
  if(cc.length>=2 && streak>=2){
    var s2=cc.slice(-3).filter(function(v){return(v.body||0)<0.30;}).length;
    if(s2>=3){ revProb=Math.min(0.88,revProb+0.12); smallLabel='3×peq'; }
    else if(s2>=2 && lastBody<0.30){ revProb=Math.min(0.85,revProb+0.07); smallLabel='2×peq'; }
  }

  // ── PATRÓN: TICK VELOCITY ─────────────────────────────────────
  // Ticks rápidos = generador decidió dirección
  // Ticks lentos = consolidación = bajar confianza
  var velLabel='';
  if(c && c.ticks>0 && c.firstTs){
    var velElapsed=Math.max(0.5,(Date.now()-c.firstTs)/1000);
    var velRate=c.ticks/velElapsed;
    var velAvg=2.0;
    if(_speedRef && _speedRef[_activeAsset||''] && _speedRef[_activeAsset||''].length>3){
      var vsr=_speedRef[_activeAsset||''];
      velAvg=vsr.reduce(function(a,b){return a+b;},0)/vsr.length;
    }
    if(velRate>velAvg*1.5)       velLabel='⚡';
    else if(velRate<velAvg*0.5){ velLabel='…'; revProb=0.50+(revProb-0.50)*0.6; }
  }

  // ── PATRÓN: PRIMEROS TICKS → dirección temprana ──────────────
  // Los primeros 3-5 ticks del OTC predicen el color con ~68-75%
  var earlySignal=null, earlyConf=0;
  if(n>=3 && n<=7 && totalMoves>=3){
    var eRatio=Math.max(upT,dnT)/totalMoves;
    if(eRatio>=1.0){  earlySignal=upT>dnT; earlyConf=0.75; }
    else if(eRatio>=0.80){ earlySignal=upT>dnT; earlyConf=0.68; }
  }

  // ── DECISIÓN SEGÚN SENSIBILIDAD SELECCIONADA ─────────────────
  var signal='none', nextDir=prevDir, confidence=0, reasons=[];
  var fewTicks=n<5;

  if(isSpike && !fewTicks){
    signal='spike'; nextDir=spikeDir; confidence=0.62;
    reasons.push('spike '+(spikeDir?'▲':'▼'));

  } else if(_tickSensitivity==='pure' || _tickSensitivity==='clear' || _tickSensitivity==='any'){
    // MODO TICKS — señal principal
    var minFlow = _tickSensitivity==='pure'?0.85 : _tickSensitivity==='clear'?0.70 : 0.55;
    var minMoves= _tickSensitivity==='pure'?5 : 4;
    if(tickCons>=minFlow && totalMoves>=minMoves && !fewTicks && (l3confirm||tickCons>=0.85)){
      signal    = tickCons>=0.85?'tick_pure':'tick_clear';
      nextDir   = tickDir;
      confidence= tickCons+(accel?0.05:0)+(velLabel==='⚡'?0.03:0);
      reasons.push(Math.round(tickCons*100)+'%'+(accel?' ⚡':velLabel?(' '+velLabel):''));
      reasons.push(totalMoves+'t');
      if(streak>=2) reasons.push(streak+'v'+(prevDir?'▲':'▼'));
      if(balLabel)  reasons.push(balLabel);

    } else if(earlySignal!==null && earlyConf>=0.68 && !isSpike){
      // SEÑAL TEMPRANA — primeros ticks muy uniformes
      signal    = 'tick_clear';
      nextDir   = earlySignal;
      confidence= earlyConf;
      reasons.push('early '+Math.round(earlyConf*100)+'%');
      reasons.push(totalMoves+'t');

    } else if(!isDoji && !isLateral && revProb>=0.70 && ticksContra && streak>=3){
      signal='reversal'; nextDir=!prevDir; confidence=revProb;
      reasons.push(streak+'v');
      if(exhaustion)  reasons.push('agot');
      if(balLabel)    reasons.push(balLabel);
      if(wedgeLabel)  reasons.push(wedgeLabel);
      if(smallLabel)  reasons.push(smallLabel);
      if(corrLabel)   reasons.push(corrLabel);
    }

  } else {
    // MODO RACHA — solo historial OTC
    if(!isDoji && !isLateral && revProb>=0.70 && ticksContra){
      signal='reversal'; nextDir=!prevDir; confidence=revProb;
      reasons.push(streak+'v '+(prevDir?'▲':'▼'));
      if(exhaustion)  reasons.push('agot');
      if(forceDrop)   reasons.push('F↓');
      if(balLabel)    reasons.push(balLabel);
      if(wedgeLabel)  reasons.push(wedgeLabel);
      if(smallLabel)  reasons.push(smallLabel);
      if(corrLabel)   reasons.push(corrLabel);
    } else if(revProb<=0.45&&streak>=1){
      signal='trend'; nextDir=prevDir; confidence=1-revProb;
      reasons.push('sigue '+streak+'v');
    } else if(streak>=2){
      signal='trend'; nextDir=prevDir; confidence=0.52;
      reasons.push(streak+'v');
    }
  }

  // Guardar predicción
  var minConf = signal==='tick_pure'?0.80 : signal==='tick_clear'?0.68 :
                signal==='reversal' ?0.68 : signal==='trend'?0.52 : 0.60;
  if(signal!=='none' && confidence>=minConf && !fewTicks){
    var pd=nextDir?'G':'R';
    if(!_lastPredSaved||_lastPredSaved.result!=='pending'||
       _lastPredSaved.signal!==signal||_lastPredSaved.dir!==pd){
      _savePrediction(signal,pd,confidence,reasons,c||_fMiniCandle);
    }
  }

  // ══════════════════════════════════════════════════════════════
  // DISPLAY — limpio, sin gráfico de líneas
  // ══════════════════════════════════════════════════════════════
  var p=0.55+0.45*Math.sin(Date.now()/220);
  var UP='#00e676', DN='#ff1744';
  var nCol  = nextDir?UP:DN;
  var nColA = nextDir?'0,230,80':'220,30,50';

  var isTick = signal==='tick_pure'||signal==='tick_clear';

  // ── ZONA CENTRAL ─────────────────────────────────────────────
  var arrowY=H*.38, labelY=H*.60, subY=H*.75, detailY=H*.88;

  if(isTick){
    // Borde brillante
    var bp=0.5+0.5*p;
    ctx.fillStyle='rgba('+nColA+','+(signal==='tick_pure'?bp:bp*.6)+')';
    ctx.fillRect(0,0,5,H); ctx.fillRect(W-5,0,5,H);
    ctx.fillStyle='rgba('+nColA+','+(bp*.3)+')';
    ctx.fillRect(0,0,W,3); ctx.fillRect(0,H-3,W,3);

    // Flecha grande
    ctx.font='bold '+Math.round(H*.32)+'px monospace';
    ctx.fillStyle=nCol; ctx.shadowColor=nCol;
    ctx.shadowBlur=signal==='tick_pure'?22*p:12;
    ctx.fillText(nextDir?'▲':'▼', cx, arrowY);
    ctx.shadowBlur=0;

    // Etiqueta señal
    ctx.font='bold 11px monospace'; ctx.fillStyle='rgba(255,255,255,.7)';
    ctx.fillText(signal==='tick_pure'?'TICKS PUROS':'TICKS CLAROS', cx, labelY);

    // Dirección
    ctx.font='bold 14px monospace'; ctx.fillStyle=nCol;
    ctx.shadowColor=nCol; ctx.shadowBlur=6;
    ctx.fillText(nextDir?'▲  SUBE':'▼  BAJA', cx, subY);
    ctx.shadowBlur=0;

    // Detalles pequeños
    ctx.font='6px monospace'; ctx.fillStyle='rgba(255,255,255,.25)';
    ctx.fillText(reasons.join('  '), cx, detailY);

    if(signal==='tick_pure'&&!_fRaf){_fRaf=true;requestAnimationFrame(_forceDraw);}

  } else if(signal==='spike'){
    ctx.fillStyle='rgba(255,200,0,.3)';
    ctx.fillRect(0,0,4,H); ctx.fillRect(W-4,0,4,H);

    ctx.font='bold '+Math.round(H*.28)+'px monospace';
    ctx.fillStyle=nCol; ctx.fillText(nextDir?'▲':'▼', cx, arrowY);

    ctx.font='bold 11px monospace'; ctx.fillStyle='rgba(255,200,0,.8)';
    ctx.fillText('⚡  SPIKE', cx, labelY);

    ctx.font='bold 13px monospace'; ctx.fillStyle=nCol;
    ctx.fillText(nextDir?'▲  SUBE':'▼  BAJA', cx, subY);

    ctx.font='6px monospace'; ctx.fillStyle='rgba(255,200,0,.3)';
    ctx.fillText('OTC sigue dirección', cx, detailY);

  } else if(signal==='reversal'){
    var bp2=0.4+0.6*p;
    ctx.fillStyle='rgba('+nColA+','+bp2+')';
    ctx.fillRect(0,0,4,H); ctx.fillRect(W-4,0,4,H);

    ctx.font='bold '+Math.round(H*.28)+'px monospace';
    ctx.fillStyle=nCol; ctx.shadowColor=nCol; ctx.shadowBlur=14*p;
    ctx.fillText(nextDir?'▲':'▼', cx, arrowY);
    ctx.shadowBlur=0;

    ctx.font='bold 11px monospace'; ctx.fillStyle='rgba(255,255,255,.7)';
    ctx.fillText('REVERSIÓN', cx, labelY);

    ctx.font='bold 13px monospace'; ctx.fillStyle=nCol;
    ctx.fillText(nextDir?'▲  SUBE':'▼  BAJA', cx, subY);

    ctx.font='6px monospace'; ctx.fillStyle='rgba(255,255,255,.22)';
    ctx.fillText(reasons.join('  '), cx, detailY);

    if(!_fRaf){_fRaf=true;requestAnimationFrame(_forceDraw);}

  } else if(signal==='trend'){
    var tA=prevDir?'0,160,60':'160,40,40';
    var tInt=streak>=4?'.55':streak>=3?'.40':'.28';
    ctx.fillStyle='rgba('+tA+','+(parseFloat(tInt)*.3)+')';
    ctx.fillRect(0,0,3,H); ctx.fillRect(W-3,0,3,H);

    ctx.font='bold '+Math.round(H*.26)+'px monospace';
    ctx.fillStyle='rgba('+tA+','+tInt+')';
    ctx.fillText(prevDir?'▲':'▼', cx, arrowY);

    ctx.font='bold 11px monospace'; ctx.fillStyle='rgba('+tA+',.65)';
    ctx.fillText(prevDir?'SIGUE ▲':'SIGUE ▼', cx, labelY);

    ctx.font='6px monospace'; ctx.fillStyle='rgba(255,255,255,.15)';
    ctx.fillText(reasons.join('  '), cx, subY);

  } else {
    // Sin señal — solo contexto
    var tAn=prevDir?'0,120,50':'120,30,30';
    ctx.font='bold '+Math.round(H*.22)+'px monospace';
    ctx.fillStyle='rgba('+tAn+',.20)';
    ctx.fillText(prevDir?'▲':'▼', cx, arrowY);

    var msg = isDoji?'doji — esperar':
              isLateral?'lateral — esperar':
              fewTicks?'cargando...':'sin señal';
    ctx.font='7px monospace'; ctx.fillStyle='rgba(255,255,255,.15)';
    ctx.fillText(msg, cx, labelY);

    // Mostrar qué necesita para dar señal
    if(!fewTicks && totalMoves>=3){
      ctx.font='5px monospace'; ctx.fillStyle='rgba(255,255,255,.08)';
      var needed = _tickSensitivity==='pure'?'85':_tickSensitivity==='clear'?'70':'55';
      ctx.fillText('ticks: '+Math.round(tickCons*100)+'% / necesita '+needed+'%', cx, subY);
    }
  }

  // ── BARRA INFERIOR ────────────────────────────────────────────
  var BY=H-14;
  ctx.fillStyle='rgba(255,255,255,.04)'; ctx.fillRect(8,BY,W-16,3);
  var bv = isTick?confidence : signal==='reversal'?confidence :
           signal==='trend'?(1-revProb) : signal==='spike'?confidence : 0.2;
  var bc = isTick?(nextDir?UP:DN) : signal==='reversal'?(nextDir?UP:DN) :
           signal==='trend'?(prevDir?'rgba(0,140,60,.5)':'rgba(140,30,30,.5)') :
           signal==='spike'?(nextDir?'rgba(0,160,60,.5)':'rgba(160,30,30,.5)') :
           'rgba(255,255,255,.08)';
  ctx.fillStyle=bc; ctx.fillRect(8,BY,(W-16)*Math.min(1,bv),3);

  // Stats OTC
  ctx.font='5px monospace'; ctx.textAlign='left';
  ctx.fillStyle='rgba(255,255,255,.08)';
  var src=cc.length>=8?'●':'○';
  var extras=[balLabel,wedgeLabel,smallLabel,corrLabel].filter(Boolean).join(' ');
  ctx.fillText(src+' rev:'+Math.round(revProb*100)+'% '+streak+'v'+(velLabel?' '+velLabel:'')+(extras?' '+extras:''), 8, H-4);
  ctx.textAlign='left';

  // ── PANEL DOM (sin segundo panel) ────────────────────────────
  // Actualizar el header del panel con última vela
  var badge=document.getElementById('cmd-acc-badge');
  if(badge){
    var ws=0,ls=0;
    _predLog.forEach(function(e){if(e.result==='win')ws++;else if(e.result==='loss')ls++;});
    var tot=ws+ls;
    badge.textContent=tot>0?(Math.round(ws/tot*100)+'%·'+tot):'';
    badge.style.color=tot>0?(ws/tot>=0.6?'#00cc44':ws/tot>=0.45?'#ffa500':'#cc2233'):'#333';
  }
}

function _drawVelas(ctx, W, H) {
  var cc=_fClosedCandles,prices=_fPrices,n=prices.length,c=_fCandle;
  var cv = _fCanvas; if (!cv || !_fCtx) return;
  var W = cv.width || 190; var H = cv.height || 308;
  if (W < 10 || H < 10) { W=190; H=308; cv.width=W; cv.height=H; }
  var ctx = _fCtx;
  ctx.clearRect(0,0,W,H);
  ctx.fillStyle='#050510'; ctx.fillRect(0,0,W,H);
  ctx.textAlign='center'; var cx=W/2;

  var cc = _fClosedCandles;   // velas cerradas [{isG,force,ticks,body}]
  var prices = _fPrices;      // ticks raw actuales
  var n = prices.length;

  // Necesitamos al menos 3 velas cerradas
  if (cc.length < 3) {
    ctx.fillStyle='rgba(255,255,255,.3)'; ctx.font='9px monospace';
    ctx.fillText('Esperando velas...', cx, H/2);
    ctx.fillStyle='rgba(255,255,255,.15)'; ctx.font='7px monospace';
    ctx.fillText(cc.length+' / 3 velas', cx, H/2+16);
    ctx.textAlign='left'; return;
  }

  // ════════════════════════════════════════════════════════════
  // MOTOR DE REVERSIÓN — basado en comportamiento entre velas
  // ════════════════════════════════════════════════════════════

  var rev = 0; // score 0-1
  var reasons = [];
  var revDir = false; // hacia dónde va la reversión

  // ── PATRÓN 1: Racha larga (3+ velas iguales) ─────────────────
  // Cuantas velas seguidas del mismo color = más probabilidad de reversa
  var streak = 1;
  var streakColor = cc[cc.length-1].isG;
  for (var i=cc.length-2; i>=0 && cc[i].isG===streakColor; i--) streak++;
  if (streak >= 4) {
    rev += 0.35; revDir = !streakColor;
    reasons.push(streak+'× '+( streakColor?'▲':'▼')+' seguidas');
  } else if (streak >= 3) {
    rev += 0.20; revDir = !streakColor;
    reasons.push('racha '+streak);
  }

  // ── PATRÓN 2: Fuerza cayendo en la racha ─────────────────────
  // Si la fuerza va bajando vela a vela = agotamiento
  if (streak >= 2) {
    var last3 = cc.slice(-Math.min(streak,3));
    var forceDrop = last3[0].force - last3[last3.length-1].force;
    if (forceDrop > 1.5) {
      rev += 0.20;
      reasons.push('fuerza ↓ '+forceDrop.toFixed(1));
    }
  }

  // ── PATRÓN 3: Vela actual va CONTRA la racha ─────────────────
  // Si los ticks actuales van en dirección contraria a la racha
  if (n >= 4 && streak >= 2) {
    var upT=0, dnT=0;
    for (var j=1; j<n; j++) {
      if (prices[j]>prices[j-1]) upT++; else if(prices[j]<prices[j-1]) dnT++;
    }
    var tickDir = upT >= dnT;
    if (tickDir !== streakColor && Math.abs(upT-dnT) >= 2) {
      rev += 0.25; revDir = tickDir;
      reasons.push('ticks '+(tickDir?'▲':'▼')+' vs racha');
    }
  }

  // ── PATRÓN 4: Vela anterior muy débil (duda del mercado) ──────
  var prevCandle = cc[cc.length-1];
  if (prevCandle.force < 3.5 && streak >= 2) {
    rev += 0.15;
    reasons.push('última débil F'+prevCandle.force.toFixed(1));
  }

  // ── PATRÓN 5: Frenazo en ticks actuales ──────────────────────
  // Los últimos 3 ticks van en contra de los 3 anteriores
  if (n >= 7) {
    var last3up=0,last3dn=0,prev3up=0,prev3dn=0;
    for (var k=n-3;k<n;k++) if(k>0){if(prices[k]>prices[k-1])last3up++;else last3dn++;}
    for (var k2=n-6;k2<n-3;k2++) if(k2>0){if(prices[k2]>prices[k2-1])prev3up++;else prev3dn++;}
    var prevDir3=prev3up>=prev3dn, lastDir3=last3up>=last3dn;
    if (prevDir3!==lastDir3 && Math.abs(last3up-last3dn)>=2) {
      rev += 0.20; revDir = lastDir3;
      reasons.push('frenazo');
    }
  }

  rev = Math.min(1, rev);

  // ════════════════════════════════════════════════════════════
  // DISPLAY
  // ════════════════════════════════════════════════════════════

  // Mini gráfico de velas cerradas (fondo siempre visible)
  var CHART_H = Math.round(H * 0.30);
  var CHART_Y = H - CHART_H - 6;
  var nBars = Math.min(12, cc.length);
  var bw = Math.floor((W-16)/nBars);
  for (var bi=0; bi<nBars; bi++) {
    var bc = cc[cc.length-nBars+bi];
    var bh = Math.max(3, Math.round((bc.force/10)*(CHART_H-4)));
    var bx = 8 + bi*bw;
    var alpha = 0.3 + (bc.force/10)*0.6;
    ctx.fillStyle = bc.isG ? 'rgba(0,200,80,'+alpha+')' : 'rgba(200,0,40,'+alpha+')';
    ctx.fillRect(bx+1, CHART_Y+CHART_H-bh, bw-2, bh);
    // Marcar racha con borde
    var inStreak = bi >= nBars-streak;
    if (inStreak) {
      ctx.strokeStyle = bc.isG ? 'rgba(0,255,100,.5)' : 'rgba(255,50,50,.5)';
      ctx.lineWidth = 1.5; ctx.strokeRect(bx+1, CHART_Y+CHART_H-bh, bw-2, bh);
    }
  }
  // Línea base chart
  ctx.strokeStyle='rgba(255,255,255,.06)'; ctx.lineWidth=1; ctx.setLineDash([]);
  ctx.beginPath(); ctx.moveTo(8,CHART_Y+CHART_H); ctx.lineTo(W-8,CHART_Y+CHART_H); ctx.stroke();

  // Score bar
  var SB_Y = CHART_Y - 14;
  ctx.fillStyle='rgba(255,255,255,.05)'; ctx.fillRect(8,SB_Y,W-16,6);
  var sbColor = rev>=0.55?'#ff1744':rev>=0.30?'#ffa500':'rgba(255,255,255,.2)';
  ctx.fillStyle=sbColor; ctx.fillRect(8,SB_Y,(W-16)*rev,6);
  ctx.font='6px monospace'; ctx.fillStyle='rgba(255,255,255,.25)';
  ctx.fillText(Math.round(rev*100)+'%', W-12, SB_Y+5);
  ctx.textAlign='left';
  ctx.textAlign='center';

  if (rev >= 0.55) {
    // ── REVERSIÓN CONFIRMADA ────────────────────────────────
    var pulse = 0.6 + 0.4*Math.sin(Date.now()/220);

    // Fondo rojo
    ctx.fillStyle='rgba(40,0,8,'+(.7+pulse*.2)+')';
    ctx.fillRect(0,0,W,CHART_Y-20);

    // Círculo
    var cr = Math.min(W,CHART_Y-20)*.28;
    var cy = (CHART_Y-20)*.38;
    ctx.globalAlpha=.15+pulse*.2;
    ctx.beginPath(); ctx.arc(cx,cy,cr*1.5,0,Math.PI*2);
    ctx.fillStyle='#ff1744'; ctx.fill();
    ctx.globalAlpha=1;
    ctx.beginPath(); ctx.arc(cx,cy,cr,0,Math.PI*2);
    ctx.fillStyle='#ff1744'; ctx.fill();
    ctx.font='bold '+Math.round(cr*.85)+'px monospace';
    ctx.fillStyle='#fff'; ctx.fillText('↕',cx,cy+cr*.3);

    // Texto
    ctx.font='bold '+Math.round(W*.10)+'px monospace';
    ctx.fillStyle='#ff3355';
    ctx.fillText('REVERSIÓN',cx,(CHART_Y-20)*.66);
    ctx.font='bold '+Math.round(W*.085)+'px monospace';
    ctx.fillStyle=revDir?'#00e676':'#ff6b6b';
    ctx.fillText(revDir?'→ SUBE':'→ BAJA',cx,(CHART_Y-20)*.82);

    // Razón
    ctx.font='7px monospace'; ctx.fillStyle='rgba(255,200,200,.7)';
    ctx.fillText(reasons[0]||'',cx,(CHART_Y-20)*.95);

    // Pulso: re-trigger via rAF, never call directly from inside draw
    if (!_fRaf) { _fRaf=true; requestAnimationFrame(_forceDraw); }

  } else if (rev >= 0.30) {
    // ── POSIBLE REVERSIÓN ───────────────────────────────────
    ctx.fillStyle='rgba(30,12,0,.8)'; ctx.fillRect(0,0,W,CHART_Y-20);

    var cr2=Math.min(W,CHART_Y-20)*.22;
    var cy2=(CHART_Y-20)*.35;
    ctx.beginPath(); ctx.arc(cx,cy2,cr2,0,Math.PI*2);
    ctx.fillStyle='rgba(255,140,0,.6)'; ctx.fill();
    ctx.font='bold '+Math.round(cr2*.9)+'px monospace';
    ctx.fillStyle='#fff'; ctx.fillText('⚠',cx,cy2+cr2*.32);

    ctx.font='bold '+Math.round(W*.09)+'px monospace';
    ctx.fillStyle='#ffa040';
    ctx.fillText('POSIBLE',cx,(CHART_Y-20)*.62);
    ctx.fillText('REVERSO',cx,(CHART_Y-20)*.75);
    ctx.font=Math.round(W*.08)+'px monospace';
    ctx.fillStyle=revDir?'rgba(0,220,100,.8)':'rgba(255,100,100,.8)';
    ctx.fillText(revDir?'→ SUBE':'→ BAJA',cx,(CHART_Y-20)*.89);
    ctx.font='7px monospace'; ctx.fillStyle='rgba(255,200,100,.5)';
    ctx.fillText(reasons.join(' · '),cx,(CHART_Y-20)*.98);

  } else {
    // ── NEUTRAL — sin señal ─────────────────────────────────
    ctx.fillStyle='rgba(5,5,16,.9)'; ctx.fillRect(0,0,W,CHART_Y-20);

    // Ticks actuales
    if (n >= 2) {
      var tH=Math.round((CHART_Y-20)*.55), tY=Math.round((CHART_Y-20)*.08);
      var pMn=Math.min.apply(null,prices), pMx=Math.max.apply(null,prices);
      var pSp=pMx-pMn||0.00001;
      var tw=(W-16)/n;
      for (var ti=1;ti<n;ti++) {
        var up2=prices[ti]>=prices[ti-1];
        var th2=Math.max(2,Math.round(((prices[ti]-pMn)/pSp)*(tH-4)));
        var tx2=8+ti*tw;
        ctx.fillStyle=up2?'rgba(0,180,70,.5)':'rgba(180,0,30,.5)';
        ctx.fillRect(tx2,tY+tH-th2,Math.max(1,tw),th2);
      }
    }

    // Info racha
    ctx.font='8px monospace';
    ctx.fillStyle=streakColor?'rgba(0,200,80,.6)':'rgba(200,0,40,.6)';
    ctx.fillText('racha '+(streakColor?'▲':'▼')+' ×'+streak, cx, CHART_Y-30);
    ctx.font='7px monospace'; ctx.fillStyle='rgba(255,255,255,.2)';
    ctx.fillText('sin reversión', cx, CHART_Y-20);
  }

  ctx.textAlign='left';
}

function _forceDraw() {
  _fRaf=false;
  var cv = _fCanvas; if (!cv || !_fCtx) return;
  var W = cv.width||190, H = cv.height||308;
  if (W<10||H<10){W=190;H=308;cv.width=W;cv.height=H;}
  var ctx = _fCtx;
  ctx.clearRect(0,0,W,H);
  ctx.fillStyle='#050510'; ctx.fillRect(0,0,W,H);

  // Sin pestañas — directo al detector
  _drawActual(ctx, W, H);
}

var _fCandlePeriod = -1; // periodo actual de la vela

function _forceRawTick(price, candle) {
  var now = Date.now();

  // ── DETECTAR NUEVA VELA y resetear ticks ──────────────────────
  if (candle && candle.period !== undefined && candle.period !== _fCandlePeriod) {
    _fCandlePeriod = candle.period;
    _fPrices = []; // resetear: solo ticks de la vela actual
    _fLastPrice = null;
  }

  // Solo agregar si el precio cambió
  if (price !== _fLastPrice) {
    _fPrices.push(price);
    if (_fPrices.length > 80) _fPrices.shift();
    // Agregar al grupo de vela actual
    if (_fPriceGroups.length > 0) {
      _fPriceGroups[_fPriceGroups.length-1].push(price);
    }
    _fLastPrice = price;
    _fLastTs    = now;
    _fStale     = false;
  } else {
    // Precio igual — marcar como stale si lleva >3s sin cambio
    _fStale = (now - _fLastTs) > 3000;
  }
  if (candle) _fCandle = candle;
  if (!_fRaf) { _fRaf=true; requestAnimationFrame(_forceDraw); }
}

// Watchdog moved inside _ensureForce

function _drawAdvanced(isG, forceBase, upTicks, dnTicks, predDir, pct, conf, gap,
                       semaforo, semaCol, semaBg, semaMsg, rem, noContra) {
  var c = _fCandle;
  if (!c) return;

  // A — ventana dinámica
  var winN = _getTickWindow();
  var wp   = _fPrices.slice(-winN);
  var wUp = 0, wDn = 0;
  for (var wi=1;wi<wp.length;wi++){
    if (wp[wi]>wp[wi-1]) wUp++; else if (wp[wi]<wp[wi-1]) wDn++;
  }
  var wTotal  = wUp+wDn||1;
  var wBull   = Math.round(wUp/wTotal*100);
  var wBear   = 100-wBull;
  var wDir    = wUp>=wDn;
  var wGap    = Math.abs(wBull-wBear);
  var wConf   = wGap>=20?'ALTA':wGap>=10?'MEDIA':'BAJA';

  // B — sesión
  var sess      = _getSession(Date.now()/1000);
  var sf        = _sessionFactor(sess.name);
  var forceAdj  = parseFloat(Math.min(10, forceBase*sf).toFixed(1));

  // C — streak
  var streak = _calcStreak();
  var streakOk = streak.n < 2 || (streak.isG === wDir);

  // D — aceleración
  var accel = _calcAccel(c);

  // E — umbral adaptativo
  var spr    = _fCandle && _fCandle.realSpreadCount > 0
    ? (_fCandle.realSpreadSum / _fCandle.realSpreadCount) / (_avgSpread(_activeAsset)||1)
    : 1;
  var athresh = _adaptiveThreshold(_fThreshold, spr);
  var advAbove = (forceAdj/10) >= athresh;

  // F — win rate
  var wr = _getWinRate(_activeAsset);
  // guardar pred actual (se compara en closeCandle)
  if (wGap >= 10) _lastPredForWin = wDir;

  // G — divergencia
  var divR = _calcDivergence(isG, upTicks, dnTicks);

  // semáforo avanzado
  var goodConf = wGap >= 10;
  var goodTime = rem <= 4 && rem > 0;
  var aS, aSCol, aSBg, aSMsg;
  if (goodConf && advAbove && goodTime && noContra && !divR.div && streakOk) {
    aS='🟢'; aSCol='#00ff88'; aSBg='rgba(0,60,25,.9)';
    aSMsg = streak.n>=3 ? '¡ENTRAR! ×'+streak.n : '¡ENTRAR AHORA!';
  } else if (goodConf && advAbove && !goodTime && noContra && streakOk) {
    aS='🟡'; aSCol='#ffc400'; aSBg='rgba(40,30,0,.8)';
    aSMsg = 'ESPERAR '+(Math.ceil(rem-4)||'')+'s';
  } else if (divR.div) {
    aS='🟠'; aSCol='#ff9900'; aSBg='rgba(50,25,0,.8)'; aSMsg=divR.msg;
  } else if (!streakOk) {
    aS='🔴'; aSCol='#ff4444'; aSBg='rgba(50,0,10,.8)'; aSMsg='STREAK CONTRA';
  } else if (!goodConf || !noContra) {
    aS='🔴'; aSCol='#ff4444'; aSBg='rgba(50,0,10,.8)';
    aSMsg = !goodConf ? 'SEÑAL DÉBIL' : 'CONTRADICCIÓN';
  } else {
    aS='🟡'; aSCol='#ffc400'; aSBg='rgba(40,30,0,.8)';
    aSMsg = !advAbove ? 'FUERZA BAJA' : 'ESPERAR';
  }

  // ── Actualizar DOM avanzado ───────────────────────────────────
  var el = function(id){ return document.getElementById(id); };
  var aArr = el('cmd-adv-arrow'); var aLbl = el('cmd-adv-label');
  var aPct = el('cmd-adv-pct');   var aSem = el('cmd-adv-sema');
  if (aArr){ aArr.textContent=wDir?'▲':'▼'; aArr.style.color=wDir?'#00e676':'#ff1744'; }
  if (aLbl){ aLbl.textContent=wDir?'COMPRAR':'VENDER'; aLbl.style.color=wDir?'#00e676':'#ff1744'; }
  if (aPct){ aPct.textContent=(wDir?wBull:wBear)+'% · '+wConf+' ('+winN+'t)';
             aPct.style.color=wGap>=20?aSCol:wGap>=10?'#ffc400':'rgba(255,255,255,.35)'; }
  if (aSem){ aSem.textContent=aS+' '+aSMsg; aSem.style.background=aSBg;
             aSem.style.color=aSCol; aSem.style.border='1px solid '+aSCol+'88'; }

  var cSess=el('cadv-sess'), cStr=el('cadv-streak'), cAcc=el('cadv-accel');
  var cThr=el('cadv-thresh'), cWr=el('cadv-wr'), cDiv=el('cadv-div');
  if (cSess){ cSess.textContent=forceAdj+'  (×'+sf.toFixed(1)+' '+sess.name+')'; }
  if (cStr) { cStr.textContent=streak.n+(streak.isG?'🟢':'🔴')+(streakOk?'':' ✗');
              cStr.style.color=streakOk?'#18ffff':'#ff9900'; }
  if (cAcc) { cAcc.textContent=accel.toFixed(2)+'x'+(accel>=1.3?' 🔥':accel<=0.7?' 💤':'');
              cAcc.style.color=accel>=1.3?'#ff9100':accel<=0.7?'rgba(255,255,255,.4)':'#18ffff'; }
  if (cThr) { cThr.textContent=athresh.toFixed(2)+(spr>1.2?' ↑spr':''); }
  if (cWr)  { cWr.textContent=wr!==null?wr+'%':'sin datos';
              cWr.style.color=wr===null?'rgba(255,255,255,.3)':wr>=55?'#00e676':wr>=45?'#ffc400':'#ff4444'; }
  if (cDiv) { cDiv.textContent=divR.msg; cDiv.style.color=divR.div?'#ff9900':'#00e676'; }

  // ── Canvas avanzado — gráfico de velas cerradas con fuerza ajustada ──
  var acv = _fEl ? _fEl._advCanvas : null;
  if (!acv || _fCollapsed) return;
  var actx = acv.getContext('2d');
  if (!actx) return;

  var AW = Math.max(80, _fEl.offsetWidth||210);
  var AH = Math.max(60, acv.offsetHeight||80);
  acv.width = AW; acv.height = AH;
  actx.clearRect(0,0,AW,AH);
  actx.fillStyle='rgba(2,2,12,.95)'; actx.fillRect(0,0,AW,AH);

  var bars = _fClosedCandles.slice(-Math.min(20,_fBars));
  var nb   = bars.length;
  if (nb < 1) {
    actx.fillStyle='rgba(255,255,255,.3)'; actx.font='7px monospace';
    actx.textAlign='center'; actx.fillText('Sin velas aún',AW/2,AH/2);
    return;
  }

  var PAD=6, GW=AW-PAD*2, GH=AH-PAD*2-10;
  var bW  = Math.max(3, Math.floor(GW/nb)-1);

  // Barras: gris=fuerza base, borde=fuerza ajustada por sesión
  bars.forEach(function(bar,i){
    var bX  = PAD + i*(bW+1);
    var bH  = Math.max(2, Math.round((bar.force/10)*GH));
    var bY  = PAD+GH-bH;
    // Base semitransparente
    actx.fillStyle = bar.isG?'rgba(0,200,83,.35)':'rgba(213,0,0,.35)';
    actx.fillRect(bX,bY,bW,bH);
    // Fuerza ajustada — borde brillante
    var adjF = Math.min(10, bar.force*sf);
    var aH2  = Math.max(2, Math.round((adjF/10)*GH));
    var aY2  = PAD+GH-aH2;
    actx.strokeStyle = bar.isG?'rgba(0,255,100,.9)':'rgba(255,50,50,.9)';
    actx.lineWidth=1.5; actx.strokeRect(bX,aY2,bW,aH2);
  });

  // Línea de tendencia fuerza ajustada
  actx.strokeStyle='#18ffff'; actx.lineWidth=1.5; actx.setLineDash([]);
  actx.beginPath();
  bars.forEach(function(bar,i){
    var adjF = Math.min(10, bar.force*sf);
    var bX   = PAD+i*(bW+1)+bW/2;
    var bY   = PAD+GH-Math.round((adjF/10)*GH);
    i===0?actx.moveTo(bX,bY):actx.lineTo(bX,bY);
  });
  actx.stroke();

  // Streak indicator encima última barra
  if (streak.n>=2 && nb>0){
    var lb  = bars[nb-1];
    var lX  = PAD+(nb-1)*(bW+1)+bW/2;
    var lF  = Math.min(10,lb.force*sf);
    var lY  = PAD+GH-Math.round((lF/10)*GH)-7;
    actx.font='bold 8px monospace'; actx.textAlign='center';
    actx.fillStyle=streak.isG?'#00ff88':'#ff4444';
    actx.fillText(streak.n+(streak.isG?'▲':'▼'),lX,lY);
  }

  // Win rate + leyenda
  actx.font='6px monospace'; actx.textAlign='right';
  actx.fillStyle=wr!==null?(wr>=55?'#00e676':wr>=45?'#ffc400':'#ff4444'):'rgba(255,255,255,.3)';
  actx.fillText(wr!==null?'WR '+wr+'%':'—',AW-PAD,AH-2);
  actx.textAlign='left'; actx.fillStyle='rgba(255,255,255,.2)';
  actx.fillText(sess.name+' ×'+sf.toFixed(1),PAD,AH-2);
}
// ════════════════════════════════════════════════════════════════
// FUNCIONES PRO
// ════════════════════════════════════════════════════════════════

// PRO-A — Detectar patrón de vela
function _detectPattern(c) {
  if (!c) return { name:'—', bull:null, strength:0, emoji:'' };
  var body   = Math.abs(c.close - c.open);
  var range  = c.high - c.low || body || 0.00001;
  var br     = body / range;
  var isG    = c.close >= c.open;
  var wickT  = isG ? c.high - c.close : c.high - c.open;
  var wickB  = isG ? c.open - c.low   : c.close - c.low;
  var wtR    = wickT / range;
  var wbR    = wickB / range;

  // Doji — cuerpo muy pequeño
  if (br < 0.08) {
    if (wtR > 0.35 && wbR > 0.35) return { name:'Doji Cruz',  bull:null,  strength:2, emoji:'✝' };
    if (wtR > 0.55) return          { name:'Doji Lápida', bull:false, strength:3, emoji:'🪦' };
    if (wbR > 0.55) return          { name:'Doji Libélula',bull:true, strength:3, emoji:'🔔' };
    return                           { name:'Doji',        bull:null,  strength:1, emoji:'◆' };
  }
  // Marubozu — cuerpo enorme sin mechas
  if (br > 0.90) return { name: isG?'Marubozu ▲':'Marubozu ▼', bull:isG, strength:5, emoji: isG?'🟩':'🟥' };
  // Martillo / Estrella Fugaz
  if (wbR > 0.55 && wtR < 0.15 && br < 0.35) return { name:'Martillo', bull:true,  strength:4, emoji:'🔨' };
  if (wtR > 0.55 && wbR < 0.15 && br < 0.35) return { name:'Est.Fugaz', bull:false, strength:4, emoji:'💫' };
  // Spinning top — cuerpo medio con mechas equilibradas
  if (br < 0.30 && wtR > 0.25 && wbR > 0.25) return { name:'Spinning',  bull:null,  strength:1, emoji:'🌀' };
  // Vela de cuerpo grande con mecha contraria
  if (isG && wbR > 0.35 && br > 0.40) return { name:'Alcista Fuerte', bull:true,  strength:4, emoji:'💪' };
  if (!isG && wtR > 0.35 && br > 0.40) return { name:'Bajista Fuerte', bull:false, strength:4, emoji:'💪' };
  // Normal
  return { name: isG?'Alcista':'Bajista', bull:isG, strength:2, emoji: isG?'▲':'▼' };
}

// PRO-B — Detectar patrón multi-vela (últimas 3)
function _detectMultiPattern(candles) {
  if (!candles || candles.length < 2) return { name:'Esperando', emoji:'⏳', bull:null };
  var n = candles.length;
  var c0 = candles[n-1]; // actual / más reciente
  var c1 = candles[n-2]; // anterior
  var c2 = n >= 3 ? candles[n-3] : null;

  var g0 = c0.isG !== undefined ? c0.isG : c0.color==='G';
  var g1 = c1.isG !== undefined ? c1.isG : c1.color==='G';
  var g2 = c2 ? (c2.isG !== undefined ? c2.isG : c2.color==='G') : null;

  // Engulfing
  if (c0.str > c1.str * 1.3) {
    if (g0 && !g1) return { name:'Engulfing ▲', emoji:'🌊', bull:true };
    if (!g0 && g1) return { name:'Engulfing ▼', emoji:'🌊', bull:false };
  }
  // Tres seguidas mismo color
  if (c2 && g0===g1 && g1===g2) {
    return g0
      ? { name:'3 Alcistas', emoji:'🚀', bull:true }
      : { name:'3 Bajistas', emoji:'🔻', bull:false };
  }
  // Reversión: 2 opuestas + actual confirma cambio
  if (c2 && g2===g1 && g0!==g1) {
    return g0
      ? { name:'Reversión ▲', emoji:'↩️', bull:true }
      : { name:'Reversión ▼', emoji:'↩️', bull:false };
  }
  // Continuación
  if (g0===g1) return g0
    ? { name:'Continuación▲', emoji:'➡️', bull:true }
    : { name:'Continuación▼', emoji:'➡️', bull:false };

  return { name:'Indecisión', emoji:'↔️', bull:null };
}

// PRO-C — Score combinado 0-100
function _calcProScore(force, sessionFactor, streak, accel, gap, pattern, wr, noContra, divOk) {
  var s = 0;
  // Fuerza (0-25)
  s += Math.round((Math.min(10, force) / 10) * 25);
  // Sesión (0-10)
  s += Math.round((Math.min(1.2, sessionFactor) / 1.2) * 10);
  // Confianza ticks (0-20)
  s += Math.round((Math.min(30, gap) / 30) * 20);
  // Patrón (0-15)
  s += Math.round((pattern.strength / 5) * 15);
  // Win rate (0-15) — solo si hay datos
  if (wr !== null) s += Math.round((Math.max(0, wr - 40) / 40) * 15);
  else s += 7; // neutral si sin datos
  // Streak (0-5) — positivo si ≤2, penalizar streak largo contrario
  s += streak.n <= 2 ? 5 : Math.max(0, 5 - (streak.n - 2) * 2);
  // Aceleración (0-5)
  s += accel >= 1.3 ? 5 : accel >= 1.0 ? 3 : 1;
  // No contradicción (0-5)
  s += noContra ? 5 : 0;
  // Sin divergencia (bonus 0 o -10)
  if (!divOk) s = Math.max(0, s - 10);
  return Math.min(100, Math.max(0, s));
}

// PRO-D — Nivel de riesgo
function _calcRisk(score, gap, spread, accel, sessionName) {
  var risk = 0;
  if (score < 40)  risk += 3;
  else if (score < 60) risk += 2;
  else risk += 1;
  if (gap < 10) risk += 2;
  if (spread > 1.5) risk += 1;
  if (accel < 0.7 || accel > 2.5) risk += 1;
  if (sessionName === 'Off' || sessionName === 'Asia') risk += 1;
  if (risk <= 2) return { level:'BAJO',  color:'#00e676', bg:'rgba(0,60,25,.8)' };
  if (risk <= 4) return { level:'MEDIO', color:'#ffc400', bg:'rgba(40,30,0,.8)' };
  return              { level:'ALTO',  color:'#ff4444', bg:'rgba(50,0,10,.8)' };
}

// PRO-E — Historial de señales PRO (últimas 5)
var _proSignalLog = [];
try { chrome.storage.local.get(['cmd_pro_siglog'], function(r) {
  if (r.cmd_pro_siglog) _proSignalLog = r.cmd_pro_siglog;
}); } catch(e8) {}

function _proRecordSignal(predDir, score, patName, actualColor) {
  // actualColor = 'G' o 'R' — se rellena al cerrar vela
  _proSignalLog.push({ d: predDir?'G':'R', s: score, p: patName, a: actualColor||null, ts: Date.now() });
  if (_proSignalLog.length > 10) _proSignalLog.shift();
  try { chrome.storage.local.set({cmd_pro_siglog: _proSignalLog}); } catch(e8) {}
}

// Hook en closeCandle para marcar resultado de señal PRO
var _lastProPred = null;

// ── _drawPro: actualiza DOM del panel PRO ─────────────────────
function _drawPro(isG, forceBase, upTicks, dnTicks, predDir, pct, conf, gap,
                  semaforo, semaCol, semaBg, semaMsg, rem, noContra) {
  var c = _fCandle;
  if (!c) return;

  // PRO-A — patrón vela actual
  var pat = _detectPattern(c);

  // PRO-B — multi-vela
  var recentCandles = _fClosedCandles.slice(-2);
  // Añadir vela actual como objeto compatible
  recentCandles.push({ isG:isG, str:forceBase, color:isG?'G':'R' });
  var multiPat = _detectMultiPattern(recentCandles);

  // Sesión y factores de avanzado (replicar para PRO)
  var sess     = _getSession(Date.now()/1000);
  var sf       = _sessionFactor(sess.name);
  var forceAdj = parseFloat(Math.min(10, forceBase * sf).toFixed(1));
  var streak   = _calcStreak();
  var accel    = _calcAccel(c);
  var spr      = c.realSpreadCount > 0 ? (c.realSpreadSum / c.realSpreadCount) / (_avgSpread(_activeAsset)||1) : 1;
  var divR     = _calcDivergence(isG, upTicks, dnTicks);
  var wr       = _getWinRate(_activeAsset);

  // PRO-C — score combinado
  var score = _calcProScore(forceAdj, sf, streak, accel, gap, pat, wr, noContra, !divR.div);

  // PRO-D — riesgo
  var risk = _calcRisk(score, gap, spr, accel, sess.name);

  // Semáforo PRO — más exigente que avanzado
  var goodConf  = gap >= 10;
  var goodTime  = rem <= 4 && rem > 0;
  var goodScore = score >= 55;
  var pS, pSCol, pSBg, pSMsg;
  if (goodConf && goodScore && goodTime && noContra && !divR.div) {
    pS='🟢'; pSCol='#00ff88'; pSBg='rgba(0,60,25,.9)'; pSMsg='¡ENTRAR AHORA!';
  } else if (goodConf && goodScore && !goodTime && noContra) {
    pS='🟡'; pSCol='#ffc400'; pSBg='rgba(40,30,0,.8)'; pSMsg='ESPERAR '+(Math.ceil(rem-4)||'')+'s';
  } else if (divR.div) {
    pS='🟠'; pSCol='#ff9900'; pSBg='rgba(50,25,0,.8)'; pSMsg=divR.msg;
  } else if (!goodConf || !noContra) {
    pS='🔴'; pSCol='#ff4444'; pSBg='rgba(50,0,10,.8)';
    pSMsg = !goodConf ? 'SEÑAL DÉBIL' : 'CONTRADICCIÓN';
  } else {
    pS='🟡'; pSCol='#ffc400'; pSBg='rgba(40,30,0,.8)';
    pSMsg = !goodScore ? 'SCORE BAJO' : 'ESPERAR';
  }

  // ── Guardar señal PRO si hay confianza suficiente ─────────────
  if (goodConf && goodScore) _lastProPred = { dir: predDir, score: score, pat: pat.name };

  // ── DOM: score ring ───────────────────────────────────────────
  var el = function(id){ return document.getElementById(id); };
  var arc = el('cmd-pro-arc');
  var scoreNum = el('cmd-pro-score-num');
  if (arc) {
    var circ = 138.2;
    var offset = circ - (score / 100) * circ;
    arc.setAttribute('stroke-dashoffset', offset.toFixed(1));
    var scoreColor = score >= 70 ? '#00e676' : score >= 50 ? '#ffc400' : '#ff4444';
    arc.setAttribute('stroke', scoreColor);
    if (scoreNum) { scoreNum.textContent = score; scoreNum.style.color = scoreColor; }
  }

  // ── DOM: señal ────────────────────────────────────────────────
  var pArr = el('cmd-pro-arrow'), pLbl = el('cmd-pro-label'), pSem = el('cmd-pro-sema');
  if (pArr){ pArr.textContent=predDir?'▲':'▼'; pArr.style.color=predDir?'#00e676':'#ff1744'; }
  if (pLbl){ pLbl.textContent=predDir?'COMPRAR':'VENDER'; pLbl.style.color=predDir?'#00e676':'#ff1744'; }
  if (pSem){ pSem.textContent=pS+' '+pSMsg; pSem.style.background=pSBg;
             pSem.style.color=pSCol; pSem.style.border='1px solid '+pSCol+'88'; }

  // ── DOM: patrón + riesgo ──────────────────────────────────────
  var pPat = el('cpro-pat'), pRisk = el('cpro-risk');
  if (pPat) {
    pPat.textContent = pat.emoji + ' ' + pat.name;
    pPat.style.color = pat.bull===true ? '#00e676' : pat.bull===false ? '#ff4444' : '#ffc400';
  }
  if (pRisk) {
    pRisk.textContent = risk.level;
    pRisk.style.color = risk.color;
    pRisk.style.background = risk.bg;
    pRisk.style.padding = '1px 4px';
    pRisk.style.borderRadius = '3px';
  }

  // ── DOM: multi-vela ───────────────────────────────────────────
  var candlesForMulti = _fClosedCandles.slice(-2);
  var multiData = [
    candlesForMulti.length >= 2 ? candlesForMulti[candlesForMulti.length-2] : null,
    candlesForMulti.length >= 1 ? candlesForMulti[candlesForMulti.length-1] : null,
    { isG:isG, str:forceBase, color:isG?'G':'R' }
  ];
  var ids = ['2','1','0'];
  multiData.forEach(function(mc, i) {
    var barEl = el('cpm-bar'+ids[i]);
    var valEl = el('cpm-v'+ids[i]);
    if (!mc) { if(barEl) barEl.style.height='4px'; return; }
    var mcG  = mc.isG !== undefined ? mc.isG : mc.color==='G';
    var mcStr= mc.str || 5;
    var barH = Math.max(4, Math.round((mcStr/10)*18)) + 'px';
    if (barEl) {
      barEl.style.height = barH;
      barEl.style.background = mcG ? '#00e676' : '#ff1744';
    }
    if (valEl) {
      valEl.textContent = (mcG?'▲':'▼') + mcStr.toFixed(1);
      valEl.style.color = mcG ? '#00e676' : '#ff4444';
    }
  });
  var trendArr = el('cpm-trend-arrow'), trendLbl = el('cpm-trend-lbl');
  if (trendArr) { trendArr.textContent = multiPat.emoji; }
  if (trendLbl) {
    trendLbl.textContent = multiPat.name.replace('Continuación','Cont.').substring(0,9);
    trendLbl.style.color = multiPat.bull===true ? '#00e676' : multiPat.bull===false ? '#ff4444' : '#ffc400';
  }

  // ── DOM: historial señales ────────────────────────────────────
  var histRows = el('cmd-pro-hist-rows');
  if (histRows) {
    // Marcar resultado de la señal anterior con la vela que acaba de cerrar
    if (_proSignalLog.length > 0) {
      var last = _proSignalLog[_proSignalLog.length-1];
      // Si no tiene resultado y la vela cerró hace menos de 90s — llenar
      if (last.a === null && _fClosedCandles.length > 0) {
        var lc = _fClosedCandles[_fClosedCandles.length-1];
        last.a = lc.isG ? 'G' : 'R';
        try { chrome.storage.local.set({cmd_pro_siglog: _proSignalLog}); } catch(e8) {}
      }
    }
    var recent = _proSignalLog.slice(-5).reverse();
    if (recent.length === 0) {
      histRows.innerHTML = '<div style="font-family:monospace;font-size:7px;color:rgba(255,255,255,.2);padding:2px 3px;">Sin señales aún — esperando confianza suficiente</div>';
    } else {
      histRows.innerHTML = recent.map(function(sig) {
        var hit = sig.a !== null ? sig.d === sig.a : null;
        var res = hit === null ? '⏳' : hit ? '✅' : '❌';
        var dirTxt = sig.d === 'G' ? '▲ COMPRAR' : '▼ VENDER';
        var dirCol = sig.d === 'G' ? '#00e676' : '#ff4444';
        return '<div class="cph-row">' +
          '<span class="cph-res">' + res + '</span>' +
          '<span class="cph-dir" style="color:' + dirCol + '">' + dirTxt + '</span>' +
          '<span class="cph-score">' + sig.s + 'pts</span>' +
          '<span class="cph-pat">' + (sig.p||'').substring(0,8) + '</span>' +
          '</div>';
      }).join('');
    }
  }

  // Registrar señal si es nueva y hay confianza (debounce por 5s)
  if (goodConf && goodScore && _fCandle) {
    var now = Date.now();
    if (!_drawPro._lastLog || (now - _drawPro._lastLog) > 5000) {
      _drawPro._lastLog = now;
      _proRecordSignal(predDir, score, pat.name, null);
    }
  }
}
_drawPro._lastLog = 0;

// ════════════════════════════════════════════════════════════════
// INSTITUCIONAL — estructuras de datos
// ════════════════════════════════════════════════════════════════

// Acumulador de ticks con timestamp para análisis institucional
var _instTicks    = [];   // { price, ts } — rolling 500 ticks
var _instOBs      = [];   // order blocks detectados
var _instManipLog = [];   // spikes detectados
var _instSessVol  = { Asia:0, 'Overlap A/E':0, Europa:0, 'Overlap E/NY':0, NY:0, Off:0 };
var _instLastManip = null;
var _instLastPrice = null;

// Hook institucional integrado directamente en _forceRawTick
// (eliminado el wrapper para evitar problemas de referencia)

// ── INST-A: Detección de manipulación (spike + reversión) ─────
var _manipPrices = [];
function _instDetectManip(price, now) {
  _manipPrices.push({ p: price, ts: now });
  if (_manipPrices.length > 30) _manipPrices.shift();
  if (_manipPrices.length < 10) return;
  var n   = _manipPrices.length;
  var ref = _manipPrices[n - 10].p;
  var peak = price;
  var peakIdx = n - 1;
  for (var i = n - 9; i < n; i++) {
    if (Math.abs(_manipPrices[i].p - ref) > Math.abs(peak - ref)) {
      peak = _manipPrices[i].p;
      peakIdx = i;
    }
  }
  var move = Math.abs(peak - ref);
  var pctMove = ref > 0 ? move / ref : 0;
  // Spike: movimiento > 0.05% en < 5 ticks, luego reversión > 60%
  if (pctMove > 0.0005 && peakIdx < n - 3) {
    var afterPeak = _manipPrices.slice(peakIdx);
    var reversion = Math.abs(price - peak) / move;
    if (reversion > 0.55) {
      var dir = peak > ref ? 'UP' : 'DOWN';
      if (!_instLastManip || (now - _instLastManip.ts) > 8000) {
        _instLastManip = {
          dir: dir, pct: (pctMove * 100).toFixed(3),
          rev: Math.round(reversion * 100), ts: now,
          price: peak
        };
        _instManipLog.push(_instLastManip);
        if (_instManipLog.length > 5) _instManipLog.shift();
      }
    }
  }
}

// ── INST-B: Order blocks ──────────────────────────────────────
// Un OB es la última vela fuerte (str > 6) antes de un movimiento de 3+ velas
function _updateOrderBlocks() {
  if (_fClosedCandles.length < 4) return;
  var candles = _fClosedCandles;
  var n = candles.length;
  // Buscar vela fuerte seguida de 3 velas del color contrario
  for (var i = n - 4; i >= Math.max(0, n - 12); i--) {
    var c = candles[i];
    if (!c || c.str < 6) continue;
    var oppCount = 0;
    for (var j = i + 1; j < Math.min(i + 4, n); j++) {
      if (candles[j] && candles[j].isG !== c.isG) oppCount++;
    }
    if (oppCount >= 2) {
      // OB detectado
      var existing = _instOBs.find(function(ob){ return ob.idx === i; });
      if (!existing) {
        _instOBs.push({
          idx: i, isG: c.isG, str: c.str,
          age: n - i, // velas de edad
          ts: Date.now()
        });
        if (_instOBs.length > 5) _instOBs.shift();
      }
    }
  }
  // Invalidar OBs muy viejos (> 20 velas)
  _instOBs = _instOBs.filter(function(ob){ return (n - ob.idx) <= 20; });
  // Actualizar edad
  _instOBs.forEach(function(ob){ ob.age = n - ob.idx; });
}

// ── INST-C: S/R desde clusters de precio ─────────────────────
function _calcSRLevels(currentPrice) {
  if (_instTicks.length < 30) return [];
  var prices = _instTicks.map(function(t){ return t.price; });
  var mn = Math.min.apply(null, prices);
  var mx = Math.max.apply(null, prices);
  var range = mx - mn || 0.0001;
  // Dividir en 20 buckets y contar densidad
  var buckets = 20;
  var counts = new Array(buckets).fill(0);
  prices.forEach(function(p) {
    var idx = Math.min(buckets - 1, Math.floor((p - mn) / range * buckets));
    counts[idx]++;
  });
  // Encontrar picos locales (densidad > promedio * 1.4)
  var avg = prices.length / buckets;
  var levels = [];
  for (var i = 1; i < buckets - 1; i++) {
    if (counts[i] > avg * 1.4 && counts[i] >= counts[i-1] && counts[i] >= counts[i+1]) {
      var lvlPrice = mn + (i + 0.5) * (range / buckets);
      var strength = Math.min(5, Math.round(counts[i] / avg));
      var type = lvlPrice > currentPrice ? 'R' : 'S';
      levels.push({ price: lvlPrice, strength: strength, type: type, count: counts[i] });
    }
  }
  // Ordenar por proximidad al precio actual
  levels.sort(function(a, b){ return Math.abs(a.price - currentPrice) - Math.abs(b.price - currentPrice); });
  return levels.slice(0, 5);
}

// ── INST-D: Zonas de liquidez ─────────────────────────────────
function _calcLiqZones(currentPrice) {
  if (_instTicks.length < 40) return [];
  var prices = _instTicks.map(function(t){ return t.price; });
  var mn = Math.min.apply(null, prices);
  var mx = Math.max.apply(null, prices);
  var range = mx - mn || 0.0001;
  // 8 zonas más amplias — detectar acumulación
  var zones = 8;
  var counts = new Array(zones).fill(0);
  prices.forEach(function(p) {
    var idx = Math.min(zones - 1, Math.floor((p - mn) / range * zones));
    counts[idx]++;
  });
  var maxCount = Math.max.apply(null, counts);
  var result = [];
  counts.forEach(function(cnt, i) {
    var pct = maxCount > 0 ? cnt / maxCount : 0;
    if (pct > 0.3) {
      var lo = mn + i * (range / zones);
      var hi = lo + (range / zones);
      result.push({ lo: lo, hi: hi, pct: pct, cnt: cnt,
                    type: (lo + hi) / 2 > currentPrice ? 'R' : 'S' });
    }
  });
  return result.sort(function(a,b){ return b.pct - a.pct; }).slice(0, 4);
}

// ── _drawInst: actualizar DOM del panel INSTITUCIONAL ─────────
function _drawInst() {
  var el = function(id){ return document.getElementById(id); };
  var currentPrice = _instLastPrice || (_fCandle ? _fCandle.close : null);
  if (!currentPrice) {
    var alertEl = el('cmd-inst-alert');
    if (alertEl) alertEl.textContent = '🏦 Esperando precios...';
    return;
  }

  _updateOrderBlocks();

  // ── Alerta principal ──────────────────────────────────────────
  var alertEl = el('cmd-inst-alert');
  if (alertEl) {
    var srLevels = _calcSRLevels(currentPrice);
    var nearest  = srLevels[0];
    if (nearest) {
      var dist     = Math.abs(nearest.price - currentPrice);
      var distPct  = (dist / currentPrice * 100).toFixed(3);
      var touching = dist / currentPrice < 0.0005;
      if (touching) {
        alertEl.textContent  = (nearest.type==='R'?'⚠️ TOCANDO RESISTENCIA':'⚠️ TOCANDO SOPORTE');
        alertEl.style.color  = nearest.type==='R' ? '#ff4444' : '#00e676';
        alertEl.style.border = '1px solid ' + (nearest.type==='R' ? '#ff4444' : '#00e676');
        alertEl.style.background = nearest.type==='R' ? 'rgba(50,0,10,.7)' : 'rgba(0,50,20,.7)';
      } else {
        alertEl.textContent  = '🏦 ' + nearest.type + ' más cercano: ' + distPct + '% · ×' + nearest.strength;
        alertEl.style.color  = 'rgba(255,255,255,.7)';
        alertEl.style.border = '1px solid rgba(255,255,255,.1)';
        alertEl.style.background = 'rgba(255,255,255,.04)';
      }
    } else {
      alertEl.textContent = '🏦 Acumulando datos...';
      alertEl.style.color = 'rgba(255,255,255,.35)';
    }
  }

  // ── S/R levels ───────────────────────────────────────────────
  var srRows = el('cinst-sr-rows');
  var priceNow = el('cinst-price-now');
  if (priceNow) priceNow.textContent = currentPrice.toFixed(5);
  if (srRows) {
    var srLevels2 = _calcSRLevels(currentPrice);
    if (!srLevels2.length) {
      srRows.innerHTML = '<div style="font-family:monospace;font-size:7px;color:rgba(255,255,255,.2);padding:2px">Acumulando ticks...</div>';
    } else {
      srRows.innerHTML = srLevels2.map(function(lv) {
        var isR    = lv.type === 'R';
        var dot    = isR ? '#ff4444' : '#00e676';
        var dist   = ((lv.price - currentPrice) / currentPrice * 100).toFixed(3);
        var bars   = '█'.repeat(lv.strength) + '░'.repeat(5 - lv.strength);
        return '<div class="cinst-level" style="background:rgba(255,255,255,.03)">' +
          '<div class="cinst-lvl-dot" style="background:' + dot + '"></div>' +
          '<span class="cinst-lvl-price" style="color:' + dot + '">' + lv.price.toFixed(5) + '</span>' +
          '<span class="cinst-lvl-tag">' + lv.type + ' ' + bars + '</span>' +
          '<span class="cinst-lvl-dist" style="color:' + (parseFloat(dist)>0?'#ff9966':'#66ff99') + '">' + (parseFloat(dist)>0?'+':'') + dist + '%</span>' +
        '</div>';
      }).join('');
    }
  }

  // ── Zonas de liquidez ─────────────────────────────────────────
  var liqRows = el('cinst-liq-rows');
  if (liqRows) {
    var zones = _calcLiqZones(currentPrice);
    if (!zones.length) {
      liqRows.innerHTML = '<div style="font-family:monospace;font-size:7px;color:rgba(255,255,255,.2);padding:2px">Sin zonas aún</div>';
    } else {
      liqRows.innerHTML = zones.map(function(z) {
        var col = z.type==='R' ? 'rgba(255,68,68,' : 'rgba(0,230,118,';
        var pct = Math.round(z.pct * 100);
        return '<div class="cinst-zone" style="background:rgba(255,255,255,.04)">' +
          '<div class="cinst-zone-fill" style="width:' + pct + '%;background:' + col + '0.35)"></div>' +
          '<span class="cinst-zone-lbl">' + z.type + ' · ' + z.lo.toFixed(5) + '–' + z.hi.toFixed(5) + ' · ' + pct + '%</span>' +
        '</div>';
      }).join('');
    }
  }

  // ── Order blocks ──────────────────────────────────────────────
  var obRows = el('cinst-ob-rows');
  if (obRows) {
    if (!_instOBs.length) {
      obRows.innerHTML = '<div style="font-family:monospace;font-size:7px;color:rgba(255,255,255,.2);padding:2px">Sin OBs detectados — necesita velas fuertes seguidas de reversión</div>';
    } else {
      obRows.innerHTML = _instOBs.slice().reverse().map(function(ob) {
        var col  = ob.isG ? '#00e676' : '#ff4444';
        var bord = ob.isG ? '#00e676' : '#ff4444';
        var fresh = ob.age <= 3 ? '🔥' : ob.age <= 7 ? '⚡' : '·';
        return '<div class="cinst-ob" style="border-color:' + bord + '44">' +
          '<span class="cinst-ob-dir" style="color:' + col + '">' + (ob.isG?'▲':'▼') + ' F' + ob.str.toFixed(1) + '</span>' +
          '<span class="cinst-ob-range">hace ' + ob.age + ' velas</span>' +
          '<span class="cinst-ob-age">' + fresh + '</span>' +
        '</div>';
      }).join('');
    }
  }

  // ── Manipulación ──────────────────────────────────────────────
  var manipVal = el('cinst-manip-val');
  if (manipVal) {
    if (_instLastManip) {
      var age = Math.round((Date.now() - _instLastManip.ts) / 1000);
      var manipCol = _instLastManip.dir === 'UP' ? '#ff9900' : '#ff9900';
      manipVal.style.color = manipCol;
      manipVal.innerHTML =
        '<span style="color:#ff9900;font-weight:bold">⚠ SPIKE ' + _instLastManip.dir + '</span>' +
        ' · ' + _instLastManip.pct + '% · rev ' + _instLastManip.rev + '%' +
        '<br><span style="color:rgba(255,255,255,.3);font-size:6px">hace ' + age + 's · precio: ' + _instLastManip.price.toFixed(5) + '</span>';
    } else {
      manipVal.style.color = 'rgba(255,255,255,.3)';
      manipVal.textContent = _instTicks.length < 20 ? 'Acumulando datos...' : '✓ Sin manipulación detectada';
    }
  }

  // ── Sesiones institucionales ──────────────────────────────────
  var sessEl = el('cmd-inst-sessions');
  if (sessEl) {
    var sessNames = ['Asia','Overlap A/E','Europa','Overlap E/NY','NY','Off'];
    var shortNames = ['ASI','OVA','EUR','OVN','NY','OFF'];
    var sessCols  = ['#29b6f6','#ab47bc','#66bb6a','#ffa726','#ef5350','#546e7a'];
    var maxVol = Math.max.apply(null, sessNames.map(function(s){ return _instSessVol[s]||0; })) || 1;
    var currentSess = _getSession(Date.now()/1000);
    sessEl.innerHTML = sessNames.map(function(name, i) {
      var vol  = _instSessVol[name] || 0;
      var pct  = Math.max(4, Math.round(vol / maxVol * 40));
      var isCur = name === currentSess.name;
      return '<div class="cinst-sess-bar" style="' + (isCur?'border:1px solid '+sessCols[i]+'66;border-radius:2px;':'')+'">' +
        '<div class="cinst-sess-vol" style="height:' + pct + 'px;background:' + sessCols[i] + (isCur?';box-shadow:0 0 4px '+sessCols[i]:'') + '"></div>' +
        '<span class="cinst-sess-name" style="color:' + (isCur?sessCols[i]:'rgba(255,255,255,.3)') + '">' + shortNames[i] + '</span>' +
        '<span class="cinst-sess-name">' + (vol>999?Math.round(vol/100)/10+'k':vol) + '</span>' +
      '</div>';
    }).join('');
  }
}



// ════════════════════════════════════════════════════════════════
// OBSERVER — detecta el activo activo en el DOM de PocketOption
// Busca el símbolo seleccionado (ej. "#AAPL_otc", "EURUSD", etc.)
// ════════════════════════════════════════════════════════════════
var _observer = null;
var _lastPredDir = null;

function _readActiveAsset() {
  // Selectores conocidos de PocketOption / po.market
  var selectors = [
    '.symbol-select__name',
    '.chart-toolbar__asset-name',
    '.instrument-name',
    '.asset-name',
    '[class*="asset"] [class*="name"]',
    '[class*="symbol"] [class*="name"]',
    '[class*="instrument"] [class*="label"]',
    '.trading-chart-panel__asset-name',
    '.chart-panel__symbol',
    '.header__asset'
  ];
  for (var si = 0; si < selectors.length; si++) {
    var el = document.querySelector(selectors[si]);
    if (el && el.textContent && el.textContent.trim().length > 1) {
      return el.textContent.trim().replace(/\s+/g, '').toUpperCase();
    }
  }
  // Fallback: buscar en el título de la página
  var title = document.title || '';
  var m = title.match(/([A-Z]{3,}[\/_]?[A-Z]{0,3})/);
  if (m) return m[1].replace('/', '');
  return null;
}

function startObserver() {
  // Si ya hay un observer activo, no duplicar
  if (_observer) return;

  // Leer activo inmediatamente al arrancar
  var initial = _readActiveAsset();
  if (initial && initial !== _activeAsset) {
    _activeAsset = initial;
    log('Activo detectado: ' + _activeAsset);
    _pushState();
    sendMeta({ type: 'payout', value: _payout || 0, asset: _activeAsset });
  }

  // MutationObserver — detecta cambios en el DOM (cambio de activo)
  _observer = new MutationObserver(function() {
    var detected = _readActiveAsset();
    if (detected && detected !== _activeAsset) {
      _activeAsset = detected;
      _candles = {};           // resetear velas al cambiar activo
      _historyInit = false;
      log('Activo cambiado: ' + _activeAsset);
      _pushState();
      sendMeta({ type: 'payout', value: _payout || 0, asset: _activeAsset });
    }
  });

  _observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: false
  });

  // Polling de respaldo cada 3s — por si el observer falla
  var _assetPoll = setInterval(function() {
    if (!_enabled) { clearInterval(_assetPoll); return; }
    var detected = _readActiveAsset();
    if (detected && detected !== _activeAsset) {
      _activeAsset = detected;
      _candles = {};
      _historyInit = false;
      log('Activo (poll): ' + _activeAsset);
      _pushState();
    }
  }, 3000);
}

chrome.runtime.onMessage.addListener(function(msg, sender, sendResponse) {
  if(msg.type==='enable'){
    _enabled=true;

    try{ chrome.storage.local.set({po_count_enabled:true}); }catch(e){}
    _activeAsset=null; _historyInit=false;
    if(msg.tf) _tf=msg.tf;
    startObserver(); _pushState();
    log('ACTIVADO ['+_tf+'s]');
    sendResponse({ok:true, asset:_activeAsset});
  } else if(msg.type==='disable'){
    _enabled=false;
    _stopClock();
    try{ chrome.storage.local.set({po_count_enabled:false}); }catch(e){}
    if(_observer){_observer.disconnect();_observer=null;}
    _candles={}; _tickTimes={}; _spreadHist={}; _historyInit=false;
    _pushState(); log('DESACTIVADO');
    sendResponse({ok:true});
  } else if(msg.type==='setTf'){
    _tf=msg.tf||60; _candles={};
    log('TF: '+_tf+'s'); sendResponse({ok:true});


  } else if(msg.type==='status'){
    _pushState();
    sendResponse({ok:true, enabled:_enabled, count:_candleCount, asset:_activeAsset,
                  tf:_tf, assets:Object.keys(_allAssets).length,
                  balance:_balance, payout:_payout,
                  openOptions:_openOptions.length, historyInit:_historyInit});
  }
  return true;
});

log('Content v7.0 listo — ISOLATED→MAIN via cmd-update');
// AUTO-ENABLE: respeta el estado guardado en storage
// IMPORTANTE: nada arranca hasta que storage responda
try {
  chrome.storage.local.get(['tf','po_count_enabled'], function(r) {
    if (r.tf) { _tf = r.tf; _candles = {}; log('TF restaurado: '+_tf+'s'); }
    // PO conteo
    var poEnabled = r.po_count_enabled !== undefined ? r.po_count_enabled : true;
    if (poEnabled) {
      _enabled = true;
      startObserver();
      _pushState();
      log('[CMD v6] Auto-enable activo — TF: '+_tf+'s');
    } else {
      _enabled = false;
      log('[CMD v6] PO conteo desactivado por configuración');
    }
  });
} catch(e) {
  // Fallback si storage falla — arrancar normal
  _enabled = true;
  startObserver();
  _pushState();
}

// ── Capturar predicción activa del index via CMD snapshot ─────
// El background inyecta window.__CMD_LATEST con executeScript
// Polling cada 2s para leer la predicción pendiente
setInterval(function() {
  try {
    // Leer __CMD_LATEST del MAIN world via CustomEvent
    document.dispatchEvent(new CustomEvent('cmd-req-pred', {}));
  } catch(e) {}
}, 2000);

// También capturar cuando llega el snapshot del background
document.addEventListener('cmd-bridge-data', function(evt) {
  if (!evt || !evt.detail) return;
  var cmd = evt.detail;
  // Si hay una predicción activa en el snapshot, guardarla
  if (cmd && cmd.pred && cmd.pred.dir) {
    _lastPredDir = cmd.pred.dir;
  }
});

log('Content v7.0 SMA ACTIVO');
console.log('%c CMD·AI v7.0 CARGADO ', 'background:#00e676;color:#000;font-size:14px;font-weight:bold');
// Crear overlay — reintentar hasta que el DOM de PO esté listo
(function _initForce() {
  if (document.body) {
    _ensureForce();
  } else {
    setTimeout(_initForce, 200);
  }
})();
// Segundo intento por si PO reemplaza el DOM al cargar
setTimeout(function() {
  if (!_fEl || !document.getElementById('cmd-force')) {
    _fEl = null; _fCanvas = null; _fCtx = null;
    _ensureForce();
  }
}, 2000);
setTimeout(function() {
  if (!_fEl || !document.getElementById('cmd-force')) {
    _fEl = null; _fCanvas = null; _fCtx = null;
    _ensureForce();
  }
}, 5000);
})();
