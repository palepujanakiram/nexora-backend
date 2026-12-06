import type { BrokerAccountRepository } from '../data/broker-accounts.ts';
import { AppError, badRequest } from '../domain/errors.ts';
import { rupees, type Paise } from '../domain/money.ts';
import type { BrokerHolding, BrokerQuote } from '../brokers/adapter.ts';
import type { BrokerGateway } from './gateway.ts';

const money = (p: Paise | null) => (p === null ? null : rupees(p));

/** Upstox quotes and holdings. Orders stay on the order service. */
export class MarketDataService {
  private readonly d: {
    accounts: BrokerAccountRepository;
    gateway: BrokerGateway;
  };

  constructor(deps: MarketDataService['d']) {
    this.d = deps;
  }

  async quotes(userId: string, instrumentKeys: string) {
    const keys = parseKeys(instrumentKeys);
    const rows = await this.d.gateway.quotes(await this.liveId(userId), keys);
    return { quotes: rows.map(quoteView) };
  }

  async holdings(userId: string) {
    const accountId = await this.liveId(userId);
    if (!accountId) throw new AppError(401, 'broker_login_failed', 'Connect Upstox to see holdings.');
    const rows = await this.d.gateway.holdings(accountId);
    return { accountId, holdings: rows.map(holdingView) };
  }

  private async liveId(userId: string): Promise<string | null> {
    const account = (await this.d.accounts.listForUser(userId)).find((a) => a.broker === 'upstox' && a.mode === 'live');
    return account?.id ?? null;
  }
}

function hasControl(key: string): boolean {
  for (const ch of key) if (ch.charCodeAt(0) < 32) return true;
  return false;
}

function parseKeys(raw: string): string[] {
  const keys = raw.split(',').map((key) => key.trim()).filter((key) => key.length > 0);
  if (keys.length === 0) throw badRequest('Send instrumentKeys, a comma-separated list of Upstox instrument keys.');
  if (keys.length > 500) throw badRequest('At most 500 instrument keys.');
  if (keys.some((key) => key.length > 120)) throw badRequest('An instrument key is too long.');
  if (keys.some((key) => hasControl(key))) throw badRequest('An instrument key contains a control character.');
  return keys;
}

function quoteView(q: BrokerQuote) {
  return {
    instrumentKey: q.instrumentKey,
    tradingSymbol: q.tradingSymbol,
    lastPrice: money(q.lastPricePaise),
    averagePrice: money(q.averagePricePaise),
    open: money(q.openPaise),
    high: money(q.highPaise),
    low: money(q.lowPaise),
    close: money(q.closePaise),
    volume: q.volume,
  };
}

function holdingView(h: BrokerHolding) {
  return {
    isin: h.isin,
    tradingSymbol: h.tradingSymbol,
    companyName: h.companyName,
    exchange: h.exchange,
    instrumentKey: h.instrumentKey,
    quantity: h.quantity,
    t1Quantity: h.t1Quantity,
    averagePrice: money(h.averagePricePaise),
    lastPrice: money(h.lastPricePaise),
    closePrice: money(h.closePricePaise),
    pnl: money(h.pnlPaise),
  };
}
