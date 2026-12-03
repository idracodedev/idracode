/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable, DisposableStore } from '../../../base/common/lifecycle.js';
import { IChannel, IServerChannel } from '../../../base/parts/ipc/common/ipc.js';
import { Client as MessagePortClient } from '../../../base/parts/ipc/electron-main/ipc.mp.js';
import { ILifecycleMainService } from '../../lifecycle/electron-main/lifecycleMainService.js';
import { ILogService } from '../../log/common/log.js';
import { ITelemetryService } from '../../telemetry/common/telemetry.js';
import { UtilityProcess } from '../../utilityProcess/electron-main/utilityProcess.js';
import { piHostChannelName, piHostModuleId } from '../common/piHost.js';
import type { HostEventMessage, HostRequest, HostResponse } from '../common/piProtocol.js';

const MAX_QUICK_RESTARTS = 3;

/**
 * The one Pi Host of the app, owned by the main process so agents keep
 * running while windows switch projects, reload or close. Windows reach it
 * through this channel: `request` forwards a host request (with an id of the
 * main process's own, so windows' ids can't collide), `onMessage` streams
 * every event to every window, and `onDidStart` fires after a (re)start, when
 * sessions from before are gone.
 */
export class PiHostMainChannel extends Disposable implements IServerChannel<string> {

	private readonly _onMessage = this._register(new Emitter<HostEventMessage>());
	private readonly _onDidStart = this._register(new Emitter<void>());

	private readonly current = this._register(new DisposableStore());
	private channel: Promise<IChannel> | undefined;
	private nextId = 1;
	private quickRestarts = 0;

	constructor(
		@ILogService private readonly log: ILogService,
		@ITelemetryService private readonly telemetry: ITelemetryService,
		@ILifecycleMainService private readonly lifecycle: ILifecycleMainService,
	) {
		super();
		this._register(lifecycle.onWillShutdown(() => this.current.clear()));
	}

	call<T>(_ctx: string, command: string, arg?: unknown): Promise<T> {
		switch (command) {
			case 'request': return this.request(arg as HostRequest) as Promise<T>;
		}
		throw new Error(`Pi Host: unknown command ${command}`);
	}

	listen<T>(_ctx: string, event: string): Event<T> {
		switch (event) {
			case 'onMessage': return this._onMessage.event as Event<T>;
			case 'onDidStart': return this._onDidStart.event as Event<T>;
		}
		throw new Error(`Pi Host: unknown event ${event}`);
	}

	private async request(request: HostRequest): Promise<HostResponse> {
		const channel = await this.getChannel();
		const response = await channel.call<HostResponse>('request', [{ ...request, id: this.nextId++ }]);
		return { ...response, id: request.id };
	}

	private getChannel(): Promise<IChannel> {
		if (!this.channel) {
			this.channel = this.start();
			this.channel.catch(() => this.channel = undefined);
		}
		return this.channel;
	}

	private async start(): Promise<IChannel> {
		const startedAt = Date.now();
		this.current.clear();
		const process = this.current.add(new UtilityProcess(this.log, this.telemetry, this.lifecycle));
		let stopped = false;
		const onStop = (code: number, signal: string) => {
			if (stopped || this.lifecycle.quitRequested) {
				return;
			}
			stopped = true;
			this.log.warn(`[hydra] Pi Host exited (code ${code}, signal ${signal})`);
			this.channel = undefined;
			this.quickRestarts = Date.now() - startedAt < 10_000 ? this.quickRestarts + 1 : 0;
			if (this.quickRestarts < MAX_QUICK_RESTARTS) {
				void this.getChannel().catch(err => this.log.error('[hydra] Pi Host restart failed', err));
			} else {
				this.log.error('[hydra] Pi Host keeps crashing; not restarting until the next request.');
				this.quickRestarts = 0;
			}
		};
		this.current.add(process.onExit(e => onStop(e.code, e.signal)));
		this.current.add(process.onCrash(e => onStop(e.code, 'ECRASH')));
		this.current.add({ dispose: () => { stopped = true; process.kill(); } });

		if (!process.start({ type: 'hydraPiHost', name: 'hydra-pi-host', entryPoint: piHostModuleId })) {
			throw new Error('Could not start the Pi Host');
		}
		const client = this.current.add(new MessagePortClient(process.connect(), 'hydra-main'));
		// The utility process serves a ProxyChannel: arguments go as an array.
		const channel = client.getChannel(piHostChannelName);
		this.current.add(channel.listen<HostEventMessage>('onMessage')(e => this._onMessage.fire(e)));
		// Windows learn of a fresh host only once it answers.
		const hello = await channel.call<HostResponse>('request', [{ id: this.nextId++, method: 'hello' }]);
		if (!hello.ok) {
			throw new Error(hello.error);
		}
		this._onDidStart.fire();
		return channel;
	}
}
