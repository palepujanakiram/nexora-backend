import { describe, expect, it } from 'vitest';

import { signIn, testApp, testClock } from '../app.ts';
import { defined, fakeFetch, json, type FakeFetch } from '../helpers.ts';

const SECRET = 'upstox-client-secret';
const ANALYTICS = 'analytics-token-value';
const ACCESS = 'AT-OWNER';
const KEY = 'NSE_EQ|INE002A01018';

const UPSTOX_ENV = {
  UPSTOX_CLIENT_ID: 'upstox-client-id',
  UPSTOX_CLIENT_SECRET: SECRET,
  UPSTOX_ANALYTICS_TOKEN: ANALYTICS,
};

function upstoxFetch(logoutStatus = () => 200): FakeFetch {
  return fakeFetch((url) => {
    if (url.includes('/v2/login/authorization/token')) return json({ access_token: ACCESS });
    if (url.includes('/v2/logout')) return json({ status: 'success', data: true }, logoutStatus());
    if (url.includes('/v3/market-quote/quotes')) {
      return json({
        status: 'success',
        data: {
          'NSE_EQ:INE002A01018': {
            instrument_token: KEY, symbol: 'RELIANCE', last_price: 2900.5, volume: 12, average_price: 2890,
            ohlc: { open: 2880, high: 2910, low: 2870, close: 2895 },
          },
        },
      });
    }
    if (url.includes('/v2/portfolio/long-term-holdings')) {
      return json({
        status: 'success',
        data: [{
          isin: 'INE002A01018', trading_symbol: 'RELIANCE', company_name: 'Reliance Industries', quantity: 2, t1_quantity: 1,
          average_price: 2800, last_price: 2900.5, pnl: 201, close_price: 2895, exchange: 'NSE', instrument_token: KEY,
        }],
      });
    }
    if (url.includes('/v2/portfolio/short-term-positions')) return json({ status: 'success', data: [] });
    throw new Error(`Unexpected network call to ${url}`);
  });
}

const bearer = (fetch: FakeFetch, part: string) =>
  fetch.calls.filter((call) => call.url.includes(part)).map((call) => call.headers['Authorization']);

describe('Upstox owner connection', () => {
  it('refuses connect until the server holds the client id and secret', async () => {
    const t = await testApp();
    const me = await signIn(t);
    const res = await t.app.inject({ method: 'GET', url: '/brokers/upstox/connect', headers: me.headers });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'upstox_not_configured' } });
    const status = await t.app.inject({ method: 'GET', url: '/brokers/upstox/status', headers: me.headers });
    expect(status.json()).toMatchObject({ status: 'not_connected', accountId: null, canTrade: false, marketData: false, tradingEnabled: false });
  });

  it('refuses to connect a paper account', async () => {
    const t = await testApp({ env: UPSTOX_ENV, fetch: upstoxFetch() });
    const me = await signIn(t);
    const linked = await t.app.inject({
      method: 'POST', url: '/broker-accounts', headers: me.headers,
      payload: { broker: 'upstox', label: 'Paper Upstox', mode: 'paper' },
    });
    expect(linked.statusCode).toBe(201);
    const res = await t.app.inject({ method: 'GET', url: '/brokers/upstox/connect', headers: me.headers });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: 'conflict' } });
  });

  it('connects, reads, blocks trading after expiry, and logs out', async () => {
    const clock = testClock();
    const fetch = upstoxFetch();
    const t = await testApp({ env: UPSTOX_ENV, fetch, clock });
    const me = await signIn(t);

    const earlyQuotes = await t.app.inject({ method: 'GET', url: `/market/quotes?instrumentKeys=${encodeURIComponent(KEY)}`, headers: me.headers });
    expect(earlyQuotes.statusCode).toBe(200);
    expect(bearer(fetch, '/v3/market-quote/quotes')).toEqual([`Bearer ${ANALYTICS}`]);
    const earlyHoldings = await t.app.inject({ method: 'GET', url: '/portfolio/holdings', headers: me.headers });
    expect(earlyHoldings.statusCode).toBe(401);

    const connect = await t.app.inject({ method: 'GET', url: '/api/v1/brokers/upstox/connect', headers: me.headers });
    expect(connect.statusCode).toBe(200);
    const started = connect.json<{ accountId: string; url: string; expiresInSeconds: number }>();
    expect(started.expiresInSeconds).toBe(600);
    expect(connect.body).not.toContain(SECRET);
    expect(connect.body).not.toContain(ANALYTICS);
    const login = new URL(started.url);
    expect(login.origin + login.pathname).toBe('https://api.upstox.com/v2/login/authorization/dialog');
    expect(login.searchParams.get('client_id')).toBe('upstox-client-id');
    expect(login.searchParams.get('redirect_uri')).toBe('https://nexora.test/api/v1/brokers/upstox/callback');
    expect(login.toString()).not.toContain(SECRET);
    const state = defined(login.searchParams.get('state'));

    const again = await t.app.inject({ method: 'GET', url: '/brokers/upstox/connect', headers: me.headers });
    expect(again.json<{ accountId: string }>().accountId).toBe(started.accountId);

    const callback = await t.app.inject({
      method: 'GET',
      url: `/api/v1/brokers/upstox/callback?code=C1&state=${encodeURIComponent(state)}`,
    });
    expect(callback.statusCode).toBe(200);
    expect(callback.body).toContain('ready to trade');
    expect(callback.body).not.toContain(ACCESS);
    expect(callback.body).not.toContain(SECRET);
    const replay = await t.app.inject({
      method: 'GET',
      url: `/brokers/upstox/callback?code=C1&state=${encodeURIComponent(state)}`,
    });
    expect(replay.statusCode).toBe(400);
    expect(replay.body).toContain('already been used');
    expect(bearer(fetch, '/authorization/token')).toHaveLength(1);

    const status = await t.app.inject({ method: 'GET', url: '/brokers/upstox/status', headers: me.headers });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      status: 'connected', accountId: started.accountId, canTrade: true, marketData: true, killSwitch: false, tradingEnabled: true,
    });
    expect(status.body).not.toContain(ACCESS);
    expect(status.body).not.toContain(SECRET);
    expect(status.body).not.toContain(ANALYTICS);

    const quotes = await t.app.inject({ method: 'GET', url: `/market/quotes?instrumentKeys=${encodeURIComponent(KEY)}`, headers: me.headers });
    expect(quotes.statusCode).toBe(200);
    expect(quotes.json()).toEqual({
      quotes: [{
        instrumentKey: KEY, tradingSymbol: 'RELIANCE', lastPrice: '2900.50', averagePrice: '2890.00',
        open: '2880.00', high: '2910.00', low: '2870.00', close: '2895.00', volume: 12,
      }],
    });
    expect(bearer(fetch, '/v3/market-quote/quotes').at(-1)).toBe(`Bearer ${ACCESS}`);

    const holdings = await t.app.inject({ method: 'GET', url: '/portfolio/holdings', headers: me.headers });
    expect(holdings.statusCode).toBe(200);
    expect(holdings.json()).toMatchObject({
      accountId: started.accountId,
      holdings: [{ isin: 'INE002A01018', tradingSymbol: 'RELIANCE', quantity: 2, t1Quantity: 1, pnl: '201.00' }],
    });
    expect(bearer(fetch, '/long-term-holdings').at(-1)).toBe(`Bearer ${ACCESS}`);

    const badKeys = await t.app.inject({ method: 'GET', url: '/market/quotes?instrumentKeys=,', headers: me.headers });
    expect(badKeys.statusCode).toBe(400);
    const tooMany = Array.from({ length: 501 }, (_, i) => `NSE_EQ|X${i}`).join(',');
    const over = await t.app.inject({ method: 'GET', url: `/market/quotes?instrumentKeys=${encodeURIComponent(tooMany)}`, headers: me.headers });
    expect(over.statusCode).toBe(400);

    await t.services.risk.setKillSwitch(true, 'halt');
    const paused = await t.app.inject({ method: 'GET', url: '/brokers/upstox/status', headers: me.headers });
    expect(paused.json()).toMatchObject({ status: 'connected', canTrade: true, killSwitch: true, tradingEnabled: false });
    expect((await t.app.inject({ method: 'GET', url: '/market/quotes?instrumentKeys=NSE_EQ|X', headers: me.headers })).statusCode).toBe(200);
    await t.services.risk.setKillSwitch(false, null);

    clock.advance(18 * 3_600_000);
    const later = await signIn(t);
    const expired = await t.app.inject({ method: 'GET', url: '/api/v1/brokers/upstox/status', headers: later.headers });
    expect(expired.json()).toMatchObject({ status: 'expired', canTrade: false, marketData: true, tradingEnabled: false });
    const after = await t.app.inject({ method: 'GET', url: `/market/quotes?instrumentKeys=${encodeURIComponent(KEY)}`, headers: later.headers });
    expect(after.statusCode).toBe(200);
    expect(bearer(fetch, '/v3/market-quote/quotes').at(-1)).toBe(`Bearer ${ANALYTICS}`);
    const held = await t.app.inject({ method: 'GET', url: '/portfolio/holdings', headers: later.headers });
    expect(held.statusCode).toBe(200);
    expect(bearer(fetch, '/long-term-holdings').at(-1)).toBe(`Bearer ${ANALYTICS}`);
    const positions = await t.app.inject({ method: 'GET', url: '/portfolio/positions', headers: later.headers });
    expect(positions.statusCode).toBe(200);
    expect(positions.json()).toMatchObject({ accounts: [{ accountId: started.accountId, positions: [] }] });
    expect(bearer(fetch, '/short-term-positions').at(-1)).toBe(`Bearer ${ANALYTICS}`);

    const off = await t.app.inject({ method: 'POST', url: '/brokers/upstox/disconnect', headers: later.headers });
    expect(off.statusCode).toBe(204);
    expect(fetch.calls.some((call) => call.method === 'DELETE' && call.url.includes('/v2/logout') && call.headers['Authorization'] === `Bearer ${ACCESS}`)).toBe(true);
    const gone = await t.app.inject({ method: 'GET', url: '/brokers/upstox/status', headers: later.headers });
    expect(gone.json()).toMatchObject({ status: 'not_connected', canTrade: false, marketData: true });
    expect(gone.body).not.toContain(ACCESS);
  });

  it('blocks data after expiry when there is no analytics token, and still drops the token if logout fails', async () => {
    const clock = testClock();
    const fetch = upstoxFetch(() => 500);
    const t = await testApp({
      env: { UPSTOX_CLIENT_ID: 'upstox-client-id', UPSTOX_CLIENT_SECRET: SECRET },
      fetch,
      clock,
    });
    const me = await signIn(t);
    const connect = await t.app.inject({ method: 'GET', url: '/brokers/upstox/connect', headers: me.headers });
    const started = connect.json<{ url: string; accountId: string }>();
    const state = defined(new URL(started.url).searchParams.get('state'));
    expect((await t.app.inject({ method: 'GET', url: `/broker-callback/upstox?code=C2&state=${encodeURIComponent(state)}` })).statusCode).toBe(200);

    clock.advance(18 * 3_600_000);
    const later = await signIn(t);
    const quotes = await t.app.inject({ method: 'GET', url: `/market/quotes?instrumentKeys=${encodeURIComponent(KEY)}`, headers: later.headers });
    expect(quotes.statusCode).toBe(401);
    expect(quotes.json()).toMatchObject({ error: { code: 'broker_error', details: { code: 'AUTH_EXPIRED' } } });
    const holdings = await t.app.inject({ method: 'GET', url: '/portfolio/holdings', headers: later.headers });
    expect(holdings.statusCode).toBe(401);

    const off = await t.app.inject({ method: 'POST', url: `/broker-accounts/${started.accountId}/disconnect`, headers: later.headers });
    expect(off.statusCode).toBe(204);
    const status = await t.app.inject({ method: 'GET', url: '/brokers/upstox/status', headers: later.headers });
    expect(status.json()).toMatchObject({ status: 'not_connected', canTrade: false, marketData: false });
  });

  it('does not serve one owner\'s holdings through the analytics token when a second Upstox account exists', async () => {
    const clock = testClock();
    const fetch = upstoxFetch();
    const t = await testApp({ env: UPSTOX_ENV, fetch, clock });
    const first = await signIn(t, '+91 90000 00001');
    const second = await signIn(t, '+91 90000 00002');
    for (const me of [first, second]) {
      const connect = await t.app.inject({ method: 'GET', url: '/brokers/upstox/connect', headers: me.headers });
      const state = defined(new URL(connect.json<{ url: string }>().url).searchParams.get('state'));
      expect((await t.app.inject({ method: 'GET', url: `/brokers/upstox/callback?code=C&state=${encodeURIComponent(state)}` })).statusCode).toBe(200);
    }
    clock.advance(18 * 3_600_000);
    const firstLater = await signIn(t, '+91 90000 00001');
    const holdings = await t.app.inject({ method: 'GET', url: '/portfolio/holdings', headers: firstLater.headers });
    expect(holdings.statusCode).toBe(401);
    expect(holdings.json()).toMatchObject({ error: { code: 'broker_error', details: { code: 'AUTH_EXPIRED' } } });
    expect(fetch.calls.some((call) => call.url.includes('/long-term-holdings'))).toBe(false);
    expect(fetch.calls.some((call) => call.headers['Authorization'] === `Bearer ${ANALYTICS}` && call.url.includes('/portfolio/'))).toBe(false);
  });
});
