import { describe, expect, it } from 'vitest';

import type { BrokerAdapter } from '../../src/brokers/adapter.ts';
import { BROKER_MODULES, BrokerRegistry } from '../../src/brokers/registry.ts';
import { PaperBroker } from '../../src/brokers/paper.ts';
import { AppError } from '../../src/domain/errors.ts';
import { testDb } from '../db.ts';
import { clock, ctx, fakeFetch, json } from '../helpers.ts';

describe('BrokerRegistry', () => {
  it('runs every standard broker', () => {
    const registry = BrokerRegistry.standard({ clock });
    expect(Object.keys(BROKER_MODULES)).toEqual(['zerodha', 'upstox', 'angelone', 'groww']);
    expect(registry.list().map((a) => a.code)).toEqual(['zerodha', 'upstox', 'angelone', 'groww']);
    for (const code of ['zerodha', 'upstox', 'angelone', 'groww']) {
      expect(registry.has(code)).toBe(true);
      expect(registry.get(code).code).toBe(code);
    }
    expect(registry.get('zerodha').label).toBe('Zerodha (Kite Connect)');
  });

  it('refuses unknown brokers with a 404', () => {
    const registry = BrokerRegistry.standard({ clock });
    expect(registry.has('paper')).toBe(false);
    try {
      registry.get('dhan');
      throw new Error('expected a throw');
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
      expect([(e as AppError).status, (e as AppError).message]).toEqual([404, 'Unknown broker "dhan".']);
    }
  });

  it('holds whatever adapters it is given', async () => {
    const paper = new PaperBroker({ db: await testDb(), clock });
    const registry = new BrokerRegistry([paper]);
    expect(registry.list()).toEqual([paper]);
    expect(registry.get('paper')).toBe(paper);
    expect(registry.has('zerodha')).toBe(false);
  });

  it('serves quotes and holdings from Upstox only; other brokers log out as a no-op', async () => {
    const registry = BrokerRegistry.standard({ clock });
    const c = ctx(fakeFetch(() => json({})));
    for (const adapter of registry.list()) {
      if (adapter.code === 'upstox') continue;
      await expect(adapter.getQuotes(c, ['NSE_EQ|X'])).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      await expect(adapter.getHoldings(c)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      await adapter.logout(c);
    }
    const paper: BrokerAdapter = new PaperBroker({ db: await testDb(), clock });
    await expect(paper.getQuotes(c, ['X'])).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(paper.getHoldings(c)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await paper.logout(c);
  });
});
