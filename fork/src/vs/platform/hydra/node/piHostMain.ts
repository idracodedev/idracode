/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

// Entry point of the Pi Host utility process. One per app, started by
// `PiHostMainChannel` in the main process, so agents outlive windows. It runs the pi SDK via `hydra-pi-host`
// and serves it on a single IPC channel.

import { Emitter } from '../../../base/common/event.js';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import { ProxyChannel } from '../../../base/parts/ipc/common/ipc.js';
import { Server as UtilityProcessServer } from '../../../base/parts/ipc/node/ipc.mp.js';
import { isUtilityProcess } from '../../../base/parts/sandbox/node/electronTypes.js';
import { IPiHostChannel, piHostChannelName } from '../common/piHost.js';
import type { HostEventMessage, HostRequest, HostResponse } from '../common/piProtocol.js';
import { PiHost } from 'hydra-pi-host';

if (!isUtilityProcess(process)) {
	throw new Error('piHostMain must run in a utility process');
}

class PiHostChannel implements IPiHostChannel {

	private readonly _onMessage = new Emitter<HostEventMessage>();
	readonly onMessage = this._onMessage.event;

	private readonly pending = new Map<number, (response: HostResponse) => void>();

	private readonly host = new PiHost(message => {
		if ('event' in message) {
			this._onMessage.fire(message);
			return;
		}
		const resolve = this.pending.get(message.id);
		this.pending.delete(message.id);
		resolve?.(message);
	});

	request(request: HostRequest): Promise<HostResponse> {
		return new Promise(resolve => {
			this.pending.set(request.id, resolve);
			void this.host.handle(request);
		});
	}

	dispose(): Promise<void> {
		return this.host.dispose();
	}
}

const disposables = new DisposableStore();
const server = disposables.add(new UtilityProcessServer());
const channel = new PiHostChannel();
server.registerChannel(piHostChannelName, ProxyChannel.fromService(channel, disposables));

process.once('exit', () => {
	void channel.dispose();
	disposables.dispose();
});
