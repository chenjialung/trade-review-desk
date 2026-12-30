/**
 * 自动化测试用的本地币安 USDⓈ-M 私有接口 mock（仅监听 127.0.0.1）。
 * 会像币安一样校验 X-MBX-APIKEY 与 HMAC-SHA256 签名，返回贴近真实的持仓 / 挂单 / 账户 JSON。
 * 只用于测试：不联网、不包含真实密钥。
 */
import crypto from 'node:crypto';
import http from 'node:http';

export const MOCK_KEY = 'testKey_0123456789abcdef';
export const MOCK_SECRET = 'testSecret_0123456789abcdefghijklmnopqrstuvwxyz';

export function defaultMockState() {
  return {
    positionAmt: '0.50',
    entryPrice: '3650.20',
    markPrice: '3660.40',
    leverage: '10',
    isolatedWallet: '183.01',
    liquidationPrice: '3401.50',
    breakEvenPrice: '3650.85',
  };
}

export function startMockBinance({ apiKey = MOCK_KEY, apiSecret = MOCK_SECRET, publicKeyPem = null, keyType = 'ed25519', state = defaultMockState(), failPath = null, failStatus = 500, clockSkewMs = 0 } = {}) {
  const calls = [];
  const timeCalls = [];
  // 模拟「币安服务器时间 - 本机时间」的偏差，用来测试客户端自动对时（-1021）。
  // failTime=true 时时间接口返回 500（模拟 /fapi/v1/time 不可用）。
  const clock = { skewMs: clockSkewMs, failTime: false };
  const serverNow = () => Date.now() + clock.skewMs;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (status, body) => {
      const raw = Buffer.from(JSON.stringify(body));
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': raw.length });
      res.end(raw);
    };
    // 公开时间接口：不需要签名/API Key，供客户端对齐签名时间戳。
    if (url.pathname === '/fapi/v1/time') {
      timeCalls.push({ at: Date.now() });
      if (clock.failTime) { send(500, { code: -1001, msg: 'mock time endpoint down' }); return; }
      send(200, { serverTime: serverNow() });
      return;
    }
    const rawQuery = url.search ? url.search.slice(1) : '';
    const lastAmp = rawQuery.lastIndexOf('&signature=');
    const unsigned = lastAmp >= 0 ? rawQuery.slice(0, lastAmp) : rawQuery;
    // URLSearchParams 会把签名里的 %2B/%2F/%3D 还原成 base64 原文
    const signature = new URLSearchParams(rawQuery).get('signature') || '';
    let signatureOk = false;
    if (publicKeyPem) {
      // 自生成 Key（Ed25519 / RSA）：验签 query 原文
      try {
        const sigBuf = Buffer.from(signature, 'base64');
        signatureOk = keyType === 'ed25519'
          ? crypto.verify(null, Buffer.from(unsigned, 'utf8'), publicKeyPem, sigBuf)
          : crypto.verify('sha256', Buffer.from(unsigned, 'utf8'), publicKeyPem, sigBuf);
      } catch { signatureOk = false; }
    } else {
      const expected = crypto.createHmac('sha256', apiSecret).update(unsigned).digest('hex');
      signatureOk = !!signature && signature === expected;
    }
    const params = Object.fromEntries(new URLSearchParams(unsigned));
    calls.push({ path: url.pathname, at: Date.now(), symbol: params.symbol || null, key: req.headers['x-mbx-apikey'] || '' });
    if (failPath === url.pathname && failPath) { send(failStatus, { code: -1001, msg: 'mock upstream failure' }); return; }
    if (req.headers['x-mbx-apikey'] !== apiKey) { send(401, { code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' }); return; }
    if (!signatureOk) { send(400, { code: -1022, msg: 'Signature for this request is not valid.' }); return; }
    const ts = Number(params.timestamp || 0);
    const recvWindow = Number(params.recvWindow || 5000);
    // 与币安一致：timestamp 比服务器时间超前 1000ms 以上，或落后超过 recvWindow，都报 -1021。
    if (!Number.isFinite(ts) || ts - serverNow() > 1000) { send(400, { code: -1021, msg: "Timestamp for this request was 1000ms ahead of the server's time." }); return; }
    if (serverNow() - ts > recvWindow) { send(400, { code: -1021, msg: 'Timestamp for this request is outside of the recvWindow.' }); return; }
    const symbol = params.symbol || 'XAUUSDT';
    if (url.pathname === '/fapi/v3/positionRisk') {
      const amt = Number(state.positionAmt);
      const mark = Number(state.markPrice);
      const upnl = (mark - Number(state.entryPrice)) * amt;
      send(200, [{
        symbol, positionSide: 'BOTH', positionAmt: state.positionAmt, entryPrice: state.entryPrice, breakEvenPrice: state.breakEvenPrice,
        markPrice: state.markPrice, unRealizedProfit: upnl.toFixed(4), liquidationPrice: state.liquidationPrice, leverage: state.leverage,
        maxNotionalValue: '1000000', marginType: state.marginType || 'isolated', isolatedMargin: '0.00000000', isAutoAddMargin: 'false',
        positionSide: 'BOTH', notional: (Math.abs(amt) * mark).toFixed(4), isolatedWallet: state.isolatedWallet, updateTime: Date.now(),
      }, {
        symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: '0.000', entryPrice: '0.0', markPrice: '90000', unRealizedProfit: '0',
      }]);
      return;
    }
    if (url.pathname === '/fapi/v1/openOrders') {
      send(200, [
        { orderId: 9001, clientOrderId: 'web_tp_1', symbol, side: 'SELL', positionSide: 'BOTH', type: 'LIMIT', timeInForce: 'GTC', origQty: '0.20', price: '3680.00', executedQty: '0', reduceOnly: true, closePosition: false, status: 'NEW', updateTime: Date.now(), workingType: 'MARK_PRICE', priceProtect: false },
        { orderId: 9002, clientOrderId: 'web_sl_1', symbol, side: 'SELL', positionSide: 'BOTH', type: 'STOP_MARKET', origQty: '0.50', price: '0', stopPrice: '3620.00', executedQty: '0', reduceOnly: true, closePosition: true, status: 'NEW', updateTime: Date.now(), workingType: 'MARK_PRICE', priceProtect: true },
        { orderId: 9003, clientOrderId: 'web_entry_1', symbol, side: 'BUY', positionSide: 'BOTH', type: 'LIMIT', timeInForce: 'GTC', origQty: '0.10', price: '3600.00', executedQty: '0', reduceOnly: false, closePosition: false, status: 'NEW', updateTime: Date.now(), workingType: 'CONTRACT_PRICE', priceProtect: false },
        { orderId: 9004, clientOrderId: 'web_trail_1', symbol, side: 'SELL', positionSide: 'BOTH', type: 'TRAILING_STOP_MARKET', origQty: '0.10', price: '0', stopPrice: '0', activationPrice: '3700.00', callbackRate: '1.0', executedQty: '0', reduceOnly: true, closePosition: false, status: 'NEW' },
        { orderId: 9005, clientOrderId: 'other_symbol', symbol: 'ETHUSDT', side: 'BUY', positionSide: 'BOTH', type: 'LIMIT', timeInForce: 'GTC', origQty: '1', price: '2000', executedQty: '0', reduceOnly: false, status: 'NEW' },
      ]);
      return;
    }
    if (url.pathname === '/fapi/v3/account') {
      send(200, { totalWalletBalance: '5200.50', totalUnrealizedProfit: '5.10', totalMarginBalance: '5205.60', totalInitialMargin: '183.01', totalMaintMargin: '9.15', availableBalance: '5017.49', assets: [] });
      return;
    }
    if (url.pathname === '/fapi/v1/listenToken') {
      send(401, { code: -2015, msg: 'mock does not issue listenToken' });
      return;
    }
    send(404, { code: -1, msg: 'mock: unknown path' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        calls,
        timeCalls,
        clock,
        state,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
