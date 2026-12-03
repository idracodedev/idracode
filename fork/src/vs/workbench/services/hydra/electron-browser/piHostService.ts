/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { HostEventMessage, HostMethod, HostParams, HostResults, IPiHostChannel, IPiHostService, piHostChannelName } from '../../../../platform/hydra/common/piHost.js';
import type { HostRequest, HostResponse } from '../../../../platform/hydra/common/piProtocol.js';

const SECRET_PREFIX = 'hydra.apiKey.';
const PROVIDERS_KEY = 'hydra.apiKeyProviders';

export class PiHostService extends Disposable implements IPiHostService {

	declare readonly _serviceBrand: undefined;

	private readonly _onEvent = this._register(new Emitter<HostEventMessage>());
	readonly onEvent = this._onEvent.event;

	private readonly _onDidStart = this._register(new Emitter<void>());
	readonly onDidStart = this._onDidStart.event;

	private proxy: Promise<IPiHostChannel> | undefined;
	private nextId = 1;
	private listening = false;
	private ready = false;

	constructor(
		@IMainProcessService private readonly mainProcess: IMainProcessService,
		@ISecretStorageService private readonly secrets: ISecretStorageService,
		@IStorageService private readonly storage: IStorageService,
		@ILogService private readonly log: ILogService,
	) {
		super();
	}

	async call<M extends HostMethod>(method: M, ...params: HostParams<M> extends undefined ? [] : [HostParams<M>]): Promise<HostResults[M]> {
		const proxy = await this.getProxy();
		const request = { id: this.nextId++, method, params: params[0] } as HostRequest;
		const response = await proxy.request(request);
		if (!response.ok) {
			throw new Error(response.error);
		}
		return response.result as HostResults[M];
	}

	async setApiKey(provider: string, apiKey: string | undefined): Promise<void> {
		const providers = new Set(this.getProvidersWithKeys());
		if (apiKey) {
			await this.secrets.set(SECRET_PREFIX + provider, apiKey);
			providers.add(provider);
		} else {
			await this.secrets.delete(SECRET_PREFIX + provider);
			providers.delete(provider);
		}
		this.storage.store(PROVIDERS_KEY, JSON.stringify([...providers]), StorageScope.APPLICATION, StorageTarget.MACHINE);
		if (this.proxy) {
			await this.call('setApiKey', { provider, apiKey: apiKey ?? null });
		}
	}

	getProvidersWithKeys(): string[] {
		try {
			const value = JSON.parse(this.storage.get(PROVIDERS_KEY, StorageScope.APPLICATION, '[]'));
			return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string') : [];
		} catch {
			return [];
		}
	}

	private getProxy(): Promise<IPiHostChannel> {
		if (!this.proxy) {
			this.proxy = this.connect();
			this.proxy.catch(() => this.proxy = undefined);
		}
		return this.proxy;
	}

	/**
	 * The Pi Host belongs to the main process and serves every window, so
	 * agents keep running while a window switches projects or closes.
	 */
	private async connect(): Promise<IPiHostChannel> {
		const channel = this.mainProcess.getChannel(piHostChannelName);
		const proxy: IPiHostChannel = {
			onMessage: channel.listen<HostEventMessage>('onMessage'),
			request: request => channel.call<HostResponse>('request', request),
		};
		if (!this.listening) {
			this.listening = true;
			this._register(proxy.onMessage(e => this._onEvent.fire(e)));
			// A restarted host lost its sessions and the keys handed to it.
			this._register(channel.listen<void>('onDidStart')(() => this.onHostRestart(proxy)));
		}
		await this.sendKeys(proxy);
		const hello = await proxy.request({ id: this.nextId++, method: 'hello' });
		if (hello.ok) {
			const { piVersion, agentDir } = hello.result as HostResults['hello'];
			this.log.info(`[hydra] Pi Host ready: pi ${piVersion}, agent dir ${agentDir}`);
		}
		this.ready = true;
		this._onDidStart.fire();
		return proxy;
	}

	private async onHostRestart(proxy: IPiHostChannel): Promise<void> {
		if (!this.ready) {
			return; // the start this window's own first request caused
		}
		await this.sendKeys(proxy);
		this.log.warn('[hydra] Pi Host restarted');
		this._onDidStart.fire();
	}

	/** Hands stored keys to pi; every window does, which is harmless. */
	private async sendKeys(proxy: IPiHostChannel): Promise<void> {
		for (const provider of this.getProvidersWithKeys()) {
			const apiKey = await this.secrets.get(SECRET_PREFIX + provider);
			if (apiKey) {
				await proxy.request({ id: this.nextId++, method: 'setApiKey', params: { provider, apiKey } });
			}
		}
	}
}

registerSingleton(IPiHostService, PiHostService, InstantiationType.Delayed);
