import type { BrokerAdapter, Credentials, LinkChallenge } from '../brokers/adapter.ts';
import type { AccountMode, BrokerAccountRecord, BrokerAccountRepository } from '../data/broker-accounts.ts';
import { newId, type SecretBox } from '../data/crypto.ts';
import { BrokerError } from '../domain/broker-error.ts';
import { AppError, badRequest, conflict, notFound } from '../domain/errors.ts';
import type { Log } from '../logging.ts';
import { accountView, connectionOf, credentialsFrom, decodeState, encodeState, flatten, LOGIN_STATE_TTL_MS, type ConnectionStatus } from './account-rules.ts';
import type { EntitlementService } from './entitlements.ts';
import type { BrokerGateway } from './gateway.ts';
import { must } from '../domain/invariant.ts';

export interface LinkAccountInput {
  broker: string;
  label: string;
  mode: AccountMode;
  /** The broker's credential fields by name (`apiKey`, `apiSecret`, plus broker extras). */
  credentials: Record<string, string>;
}

/** The Upstox app's client id and secret, from the secrets manager. The apps never see them. */
export interface UpstoxAppCredentials {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface UpstoxConnection {
  status: ConnectionStatus;
  accountId: string | null;
  expiresAt: string | null;
  /** A daily Upstox session is in force, so orders can be sent. */
  canTrade: boolean;
  /** Quotes can be read: a live session, or the read-only Analytics Token. */
  marketData: boolean;
}

export interface BrokerAccountDeps {
  accounts: BrokerAccountRepository;
  gateway: BrokerGateway;
  entitlements: EntitlementService;
  box: SecretBox;
  clock: () => Date;
  log: Log;
  /** Where brokers redirect after login: `<PUBLIC_URL>/broker-callback/<broker>`. */
  callbackBase: string;
  /** Set when the server holds the Upstox app credentials. Null until they are configured. */
  upstoxApp?: UpstoxAppCredentials | null;
  /** True when an Upstox Analytics Token is configured. The token itself stays in the adapter. */
  readOnlyMarketData?: boolean;
}

/** Linking, re-linking and unlinking broker accounts. Part of the broker gateway: it handles credentials. */
export class BrokerAccountService {
  private readonly d: BrokerAccountDeps & { upstoxApp: UpstoxAppCredentials | null; readOnlyMarketData: boolean };

  constructor(deps: BrokerAccountDeps) {
    this.d = { ...deps, upstoxApp: deps.upstoxApp ?? null, readOnlyMarketData: deps.readOnlyMarketData ?? false };
  }

  /** Supported brokers and what each can do. */
  brokers() {
    return this.d.gateway.brokers().map((a) => ({
      code: a.code,
      label: a.label,
      capabilities: a.capabilities,
      credentialFields: a.credentialFields,
    }));
  }

  async list(userId: string) {
    return Promise.all((await this.d.accounts.listForUser(userId)).map(async (a) => this.view(a)));
  }

  async get(userId: string, id: string) {
    return this.view(await this.owned(userId, id));
  }

  /** Stores the account (encrypted) and starts the broker's login. */
  async link(userId: string, input: LinkAccountInput) {
    const adapter = this.d.gateway.brokerAdapter(input.broker);
    const label = input.label.trim();
    if (!label) throw badRequest('Give the account a name.');
    const credentials = credentialsFrom(adapter, input.credentials, input.mode === 'live');
    const entitlement = await this.d.entitlements.check(userId);
    const plan = entitlement.plan;
    if (plan) {
      if (!plan.brokers.includes(adapter.code)) throw new AppError(402, 'plan_limit', `Your plan doesn't include ${adapter.label}.`, { limit: 'brokers' });
      if ((await this.d.accounts.countForUser(userId)) >= plan.maxAccounts) {
        throw new AppError(402, 'plan_limit', `Your plan links at most ${plan.maxAccounts} accounts.`, { limit: 'max_accounts', max: plan.maxAccounts });
      }
    }
    const existing = await this.d.accounts.listForUser(userId);
    if (existing.some((a) => a.label.toLowerCase() === label.toLowerCase())) throw conflict('You already have an account with this name.');
    const account: BrokerAccountRecord = {
      id: newId('ba'),
      userId,
      broker: adapter.code,
      label,
      mode: input.mode,
      credentialsEnc: this.d.box.encrypt(JSON.stringify(credentials)),
      tokenEnc: null,
      tokenExpiresAt: null,
      tokenState: 'none',
      tokenMessage: null,
      lastAuthAt: null,
      createdAt: this.d.clock(),
    };
    await this.d.accounts.insert(account);
    this.d.log.info({ userId, accountId: account.id, broker: adapter.code, mode: account.mode, event: 'account_linked' }, 'broker account linked');
    return { account: await this.view(account), link: await this.challenge(account, adapter, credentials) };
  }

  /** The broker login to (re)do for today. */
  async relink(userId: string, id: string): Promise<LinkChallenge> {
    const account = await this.owned(userId, id);
    const adapter = this.d.gateway.brokerAdapter(account.broker);
    return this.challenge(account, adapter, this.d.gateway.credentials(account));
  }

  /** Finishes the login with the redirect parameters or what the user typed (TOTP, …). */
  async completeLink(userId: string, id: string, params: Record<string, string>) {
    const account = await this.owned(userId, id);
    return this.finish(account, params);
  }

  /** The broker redirected the browser to us. [state] says which account, and is consumed. */
  async callback(broker: string, params: Record<string, string>) {
    const { accountId, nonce } = decodeState(this.d.box, params['state'], this.d.clock());
    const account = await this.d.accounts.find(accountId);
    if (account?.broker !== broker) throw notFound('Broker account not found.');
    if (!(await this.d.accounts.consumeLoginState(nonce, accountId, this.d.clock()))) {
      throw badRequest('This login link has already been used. Start again from the app.');
    }
    return this.finish(account, params);
  }

  async update(userId: string, id: string, patch: { mode?: AccountMode | undefined }) {
    const account = await this.owned(userId, id);
    if (patch.mode && patch.mode !== account.mode) {
      if (patch.mode === 'live') credentialsFrom(this.d.gateway.brokerAdapter(account.broker), flatten(this.d.gateway.credentials(account)), true);
      await this.d.accounts.setMode(id, patch.mode);
      this.d.log.info({ userId, accountId: id, mode: patch.mode, event: 'account_mode' }, 'broker account mode changed');
    }
    return this.view(must(await this.d.accounts.find(id), `account ${id} (just updated)`));
  }

  /** Unlinks the account and deletes its stored credentials. Past orders stay in the audit trail. */
  async unlink(userId: string, id: string): Promise<void> {
    const account = await this.owned(userId, id);
    await this.revokeAtBroker(account);
    if (!(await this.d.accounts.delete(userId, id))) throw notFound('Broker account not found.');
    this.d.log.info({ userId, accountId: id, event: 'account_unlinked' }, 'broker account unlinked');
  }

  /**
   * Logs out at the broker, then deletes the stored token. Credentials stay,
   * so the next Connect is one tap. A failed logout still drops the local token.
   */
  async disconnect(userId: string, id: string): Promise<void> {
    const account = await this.owned(userId, id);
    await this.revokeAtBroker(account);
    await this.d.accounts.clearToken(id);
    this.d.log.info({ userId, accountId: id, broker: account.broker, event: 'broker_disconnected' }, 'broker session ended');
  }

  /**
   * Starts the owner's Upstox login. The app sends no client id or secret:
   * those live on the server. The first call creates the live account.
   */
  async upstoxConnect(userId: string): Promise<{ accountId: string; url: string; expiresInSeconds: number }> {
    const existing = (await this.d.accounts.listForUser(userId)).filter((a) => a.broker === 'upstox');
    const account = existing.find((a) => a.mode === 'live') ?? existing[0];
    if (!account) {
      const app = this.d.upstoxApp;
      if (!app) {
        throw new AppError(
          503,
          'upstox_not_configured',
          'Upstox is not configured on this server. Set the client id and client secret in the secrets manager.',
        );
      }
      const linked = await this.link(userId, {
        broker: 'upstox',
        label: 'Upstox',
        mode: 'live',
        credentials: { apiKey: app.clientId, apiSecret: app.clientSecret, redirectUri: app.redirectUri },
      });
      return this.redirectOf(linked.account.id, linked.link);
    }
    return this.redirectOf(account.id, await this.relink(userId, account.id));
  }

  /** Connected, expired, or not connected. Never the token. */
  async upstoxStatus(userId: string): Promise<UpstoxConnection> {
    const account = (await this.d.accounts.listForUser(userId)).find((a) => a.broker === 'upstox' && a.mode === 'live') ?? null;
    if (!account) {
      return { status: 'not_connected', accountId: null, expiresAt: null, canTrade: false, marketData: this.d.readOnlyMarketData };
    }
    const status = connectionOf(account, this.d.clock());
    return {
      status,
      accountId: account.id,
      expiresAt: account.tokenExpiresAt?.toISOString() ?? null,
      canTrade: status === 'connected',
      marketData: status === 'connected' || this.d.readOnlyMarketData,
    };
  }

  /** Logs the owner's Upstox session out and deletes the token. */
  async upstoxDisconnect(userId: string): Promise<void> {
    const account = (await this.d.accounts.listForUser(userId)).find((a) => a.broker === 'upstox');
    if (!account) throw notFound('No Upstox account is connected.');
    await this.disconnect(userId, account.id);
  }

  /** Renews sessions that have expired, where brokers allow it; flags the rest for re-linking. */
  async refreshSessions(): Promise<{ checked: number; needUser: number }> {
    const now = this.d.clock();
    let checked = 0;
    let needUser = 0;
    for (const a of await this.d.accounts.listAll()) {
      if (a.mode !== 'live' || a.tokenState === 'none' || a.tokenState === 'needs_user_action') continue;
      if (a.tokenExpiresAt && a.tokenExpiresAt > now) continue;
      checked++;
      if (!(await this.d.gateway.ensureSession(a))) needUser++;
    }
    return { checked, needUser };
  }

  /** Re-encrypts every credential still under an older key version. Returns how many accounts changed. */
  async reencrypt(): Promise<number> {
    let changed = 0;
    for (const a of await this.d.accounts.listAll()) {
      const stale = this.d.box.isStale(a.credentialsEnc) || (a.tokenEnc !== null && this.d.box.isStale(a.tokenEnc));
      if (!stale) continue;
      await this.d.accounts.saveCredentials(
        a.id,
        this.d.box.encrypt(this.d.box.decrypt(a.credentialsEnc)),
        a.tokenEnc === null ? null : this.d.box.encrypt(this.d.box.decrypt(a.tokenEnc)),
      );
      changed++;
    }
    return changed;
  }

  private async finish(account: BrokerAccountRecord, params: Record<string, string>) {
    if (account.mode === 'paper') return this.view(account);
    const adapter = this.d.gateway.brokerAdapter(account.broker);
    try {
      const tokens = await adapter.completeLink(this.d.gateway.context(account, adapter), { params });
      await this.d.gateway.saveToken(account.id, tokens);
    } catch (e) {
      if (e instanceof BrokerError) {
        await this.d.accounts.setTokenState(account.id, 'needs_user_action', e.message);
        throw new AppError(e.code === 'AUTH_EXPIRED' ? 401 : 502, 'broker_login_failed', e.message, { code: e.code });
      }
      throw e;
    }
    this.d.log.info({ accountId: account.id, broker: account.broker, event: 'broker_login' }, 'broker session started');
    return this.view(must(await this.d.accounts.find(account.id), `account ${account.id} (just linked)`));
  }

  private async challenge(account: BrokerAccountRecord, adapter: BrokerAdapter, credentials: Credentials): Promise<LinkChallenge> {
    if (account.mode === 'paper') return { kind: 'input', fields: [], message: 'Paper accounts need no broker login.', url: null };
    const now = this.d.clock();
    const nonce = newId('oa');
    await this.d.accounts.purgeLoginStates(now);
    await this.d.accounts.insertLoginState(nonce, account.id, new Date(now.getTime() + LOGIN_STATE_TTL_MS));
    const state = encodeState(this.d.box, account.id, nonce, now);
    return adapter.startLink({ credentials, state, callbackUrl: `${this.d.callbackBase}/${adapter.code}` });
  }

  private redirectOf(accountId: string, link: LinkChallenge): { accountId: string; url: string; expiresInSeconds: number } {
    if (link.kind !== 'redirect') throw new AppError(409, 'conflict', 'This Upstox account is in paper mode. Switch it to live to connect.');
    return { accountId, url: link.url, expiresInSeconds: LOGIN_STATE_TTL_MS / 1000 };
  }

  /** Best-effort logout. The local token is removed either way. */
  private async revokeAtBroker(account: BrokerAccountRecord): Promise<void> {
    if (account.mode !== 'live' || !account.tokenEnc) return;
    const adapter = this.d.gateway.brokerAdapter(account.broker);
    try {
      await adapter.logout(this.d.gateway.context(account, adapter));
    } catch (e) {
      const code = e instanceof BrokerError ? e.code : 'UNKNOWN';
      this.d.log.warn({ accountId: account.id, broker: account.broker, code, event: 'broker_logout_failed' }, 'broker logout failed; the stored token will still be deleted');
    }
  }

  private async owned(userId: string, id: string): Promise<BrokerAccountRecord> {
    const account = await this.d.accounts.findOwned(userId, id);
    if (!account) throw notFound('Broker account not found.');
    return account;
  }

  private async view(a: BrokerAccountRecord) {
    return accountView(a, this.d.gateway.credentials(a).apiKey, this.d.clock());
  }
}

export { maskKey } from './account-rules.ts';
