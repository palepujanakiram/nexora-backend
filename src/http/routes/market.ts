import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import type { Services } from '../../container.ts';
import { AppError } from '../../domain/errors.ts';
import { exchangeOf } from '../../domain/signal.ts';
import { toPaise } from '../../domain/money.ts';
import { instrumentId } from '../../domain/instrument.ts';
import { principalOf } from '../app.ts';
import { AnalyticsQuery, InstrumentQuery, LevelsQuery, ParseSignalBody, QuotesQuery, SignalsFeedQuery, parse } from '../schemas.ts';

export const EGRESS_IP_URL = 'https://api.ipify.org?format=json';

const EGRESS_CACHE_MS = 60_000;

/** Looks up the egress IP, remembering a successful answer for a minute. Failures are not cached. */
export function createEgressLookup(fetch: Services['fetch']): () => Promise<string | null> {
  let cached: { at: number; ip: string } | null = null;
  return async () => {
    if (cached && Date.now() - cached.at < EGRESS_CACHE_MS) return cached.ip;
    let ip: unknown;
    try {
      const res = await fetch(EGRESS_IP_URL, { signal: AbortSignal.timeout(5000) });
      ip = ((await res.json()) as { ip?: unknown }).ip;
    } catch {
      ip = null;
    }
    if (typeof ip !== 'string' || !ip) return null;
    cached = { at: Date.now(), ip };
    return ip;
  };
}

/** Nexora's own EMA Pivot signals API (vendor-hosted; never called from app or browser code). */
export const EPS_API_URL = 'https://zxrzvywkyhyssajdkdpy.supabase.co/functions/v1/eps-api';

/** Elliott levels for NIFTY and SENSEX premiums (vendor-hosted; the x-api-key stays on this server). */
export const LEVELS_API_URL = 'https://zxrzvywkyhyssajdkdpy.supabase.co/functions/v1/levels-api';

interface VendorFailure {
  code: string;
  unreachable: string;
  status: string;
  body: string;
}

/** Forwards a GET to a vendor JSON API. The key is a request header, never part of the URL or the response. */
async function proxyJson(fetch: Services['fetch'], url: string, key: string, failure: VendorFailure): Promise<unknown> {
  let upstream: Response;
  try {
    upstream = await fetch(url, { headers: { 'x-api-key': key } });
  } catch {
    throw new AppError(502, failure.code, failure.unreachable);
  }
  if (!upstream.ok) throw new AppError(502, failure.code, failure.status);
  try {
    return await upstream.json();
  } catch {
    throw new AppError(502, failure.code, failure.body);
  }
}

/** Sets only the query fields the caller sent, so the vendor keeps its defaults for the rest. */
function vendorUrl(base: string, query: Record<string, string | number | undefined>): string {
  const target = new URL(base);
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) target.searchParams.set(name, String(value));
  }
  return target.toString();
}

/** Instruments, positions, signals, analytics and server facts. */
export const marketRoutes =
  (s: Services, egressIp: () => Promise<string | null>): FastifyPluginAsync =>
  async (app) => {
    app.get('/instruments', async (request) => ({ instruments: await s.instruments.search(parse(InstrumentQuery, request.query)) }));

    /** Live positions per linked account, read from the brokers. Never gated. The portfolio path is the same read. */
    const positions = async (request: FastifyRequest) => ({ accounts: await s.positions.live(principalOf(request).user.id) });
    app.get('/positions', positions);
    app.get('/portfolio/positions', positions);

    /** Upstox quotes. A daily session or the Analytics Token. The kill switch does not block this. */
    app.get('/market/quotes', async (request) => s.marketData.quotes(principalOf(request).user.id, parse(QuotesQuery, request.query).instrumentKeys));

    /** Upstox delivery holdings. Never the token. */
    app.get('/portfolio/holdings', async (request) => s.marketData.holdings(principalOf(request).user.id));

    /** Parses a free-text option signal into the canonical instrument and suggested order fields. Places nothing. */
    app.post('/signals/parse', async (request) => {
      const signal = s.parser.parse(parse(ParseSignalBody, request.body).text);
      const id = instrumentId({
        exchange: exchangeOf(signal),
        type: signal.optionType,
        underlying: signal.underlying,
        expiry: signal.expiry,
        strikePaise: toPaise(signal.strike),
      });
      const known = (await s.instruments.search({ underlying: signal.underlying, type: signal.optionType, expiry: signal.expiry, limit: 500 })).some(
        (i) => i.id === id,
      );
      return {
        signal,
        instrumentId: known ? id : null,
        order: { side: signal.action, orderType: 'LIMIT', price: String(signal.entryHigh) },
        warnings: known ? signal.warnings : [...signal.warnings, `Instrument ${id} isn't in the instrument master yet.`],
      };
    });

    /**
     * Live NIFTY/SENSEX signals from Nexora's EMA Pivot rule, proxied so the
     * vendor's x-api-key stays server-side only — the app never holds it.
     * Measured-good defaults (both symbols, 15m/30m/1H, no option premium
     * signals): the vendor's own testing shows 3m/5m and option premium
     * signals lose money.
     */
    app.get('/signals/feed', async (request) => {
      const q = parse(SignalsFeedQuery, request.query);
      const key = s.config.EPS_API_KEY;
      if (!key) throw new AppError(503, 'eps_not_configured', 'The signals feed is not configured on this server.');
      const target = vendorUrl(EPS_API_URL, { symbols: q.symbols, tfs: q.tfs, history: q.history });
      return proxyJson(s.fetch, target, key, {
        code: 'eps_unavailable',
        unreachable: "Couldn't reach the signals service. Try again.",
        status: 'The signals service is unavailable. Try again.',
        body: 'The signals service returned an unexpected response.',
      });
    });

    /**
     * Elliott levels (index and option-premium readings) from Nexora's levels
     * service. Same arrangement as /signals/feed: the app calls us, and the
     * vendor's x-api-key never leaves this server. Query parameters only trim
     * what the vendor returns; with none, the vendor's own defaults apply.
     */
    app.get('/levels', async (request) => {
      const q = parse(LevelsQuery, request.query);
      const key = s.config.LEVELS_API_X_API_KEY;
      if (!key) throw new AppError(503, 'levels_not_configured', 'The levels feed is not configured on this server.');
      const target = vendorUrl(LEVELS_API_URL, {
        symbols: q.symbols,
        tfs: q.tfs,
        days: q.days,
        day: q.day,
        shape: q.shape,
        targets: q.targets,
        offset: q.offset,
        limit: q.limit,
      });
      return proxyJson(s.fetch, target, key, {
        code: 'levels_unavailable',
        unreachable: "Couldn't reach the levels service. Try again.",
        status: 'The levels service is unavailable. Try again.',
        body: 'The levels service returned an unexpected response.',
      });
    });

    app.get('/analytics/execution', async (request) => s.analytics.execution(principalOf(request).user.id, parse(AnalyticsQuery, request.query)));

    app.get('/analytics/pnl', async (request) => s.analytics.pnl(principalOf(request).user.id, parse(AnalyticsQuery, request.query)));

    /** The public IP brokers see orders coming from, and whether it is one they were given. */
    app.get('/server/ip', async () => {
      const ip = await egressIp();
      if (!ip) throw new AppError(502, 'ip_lookup_failed', 'Could not look up the server IP. Try again.');
      const registered = s.config.REGISTERED_EGRESS_IPS;
      return { ip, registered, matches: registered.length === 0 ? null : registered.includes(ip), liveTrading: s.config.LIVE_TRADING };
    });
  };
