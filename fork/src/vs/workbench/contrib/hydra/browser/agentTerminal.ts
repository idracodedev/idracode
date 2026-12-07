/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { ITerminalChildProcess, ITerminalLaunchError, ITerminalLaunchResult, IProcessPropertyMap, ProcessPropertyType } from '../../../../platform/terminal/common/terminal.js';
import { HostEventMessage, IPiHostService, SessionInfo } from '../../../../platform/hydra/common/piHost.js';
import { BasePty } from '../../terminal/common/basePty.js';
import { ITerminalService } from '../../terminal/browser/terminal.js';
import { IHydraAgents } from './hydraAgents.js';
import { HydraCommands } from './hydra.js';

type TerminalEvent = Extract<HostEventMessage, { event: 'terminal' }>;

/**
 * A workbench terminal showing pi's own TUI for an agent that runs in the pi
 * host. The TUI runs in the host, on the agent's session; this pty only moves
 * bytes over the host connection. See docs/TERMINAL_VIEW.md.
 */
export class AgentTerminalPty extends BasePty implements ITerminalChildProcess {

	private terminalId: string | undefined;
	/** Events that arrive before openTerminal answers with the id. */
	private early: TerminalEvent[] | undefined = [];
	private exited = false;

	constructor(
		id: number,
		private readonly session: SessionInfo,
		cols: number,
		rows: number,
		private readonly piHost: IPiHostService,
	) {
		super(id, /* shouldPersist */ false);
		this._lastDimensions.cols = cols;
		this._lastDimensions.rows = rows;
		this._properties.cwd = this._properties.initialCwd = session.cwd;
		this._register(piHost.onEvent(e => {
			if (e.event !== 'terminal') {
				return;
			}
			if (this.early) {
				this.early.push(e);
			} else if (e.terminalId === this.terminalId) {
				this.handle(e);
			}
		}));
	}

	async start(): Promise<ITerminalLaunchError | ITerminalLaunchResult | undefined> {
		try {
			const { terminalId } = await this.piHost.call('openTerminal', {
				sessionId: this.session.sessionId,
				cols: Math.max(this._lastDimensions.cols, 20),
				rows: Math.max(this._lastDimensions.rows, 5),
			});
			this.terminalId = terminalId;
		} catch (err) {
			this.early = undefined;
			return { message: err instanceof Error ? err.message : String(err) };
		}
		this.handleReady({ pid: -1, cwd: this.session.cwd, windowsPty: undefined });
		const early = this.early ?? [];
		this.early = undefined;
		for (const e of early) {
			if (e.terminalId === this.terminalId) {
				this.handle(e);
			}
		}
		return undefined;
	}

	private handle(e: TerminalEvent): void {
		if (e.data.type === 'output') {
			this.handleData(e.data.data);
		} else {
			this.exit();
		}
	}

	input(data: string): void {
		if (this.terminalId && !this.exited) {
			void this.piHost.call('terminalInput', { terminalId: this.terminalId, data });
		}
	}

	resize(cols: number, rows: number): void {
		if (cols === this._lastDimensions.cols && rows === this._lastDimensions.rows) {
			return;
		}
		this._lastDimensions.cols = cols;
		this._lastDimensions.rows = rows;
		if (this.terminalId && !this.exited) {
			void this.piHost.call('terminalResize', { terminalId: this.terminalId, cols, rows });
		}
	}

	shutdown(_immediate: boolean): void {
		if (this.terminalId && !this.exited) {
			void this.piHost.call('closeTerminal', { terminalId: this.terminalId }).catch(() => { /* the host went away */ });
		}
		this.exit();
	}

	private exit(): void {
		if (this.exited) {
			return;
		}
		this.exited = true;
		// Asynchronous, like other ptys: the process manager may still be in shutdown().
		queueMicrotask(() => {
			this.handleExit(undefined);
			this.dispose();
		});
	}

	async clearBuffer(): Promise<void> { }
	acknowledgeDataEvent(_charCount: number): void { }
	async setUnicodeVersion(_version: '6' | '11'): Promise<void> { }
	async processBinary(_data: string): Promise<void> { }
	sendSignal(_signal: string): void { }
	async refreshProperty<T extends ProcessPropertyType>(type: T): Promise<IProcessPropertyMap[T]> {
		return this._properties[type];
	}
	async updateProperty<T extends ProcessPropertyType>(_type: T, _value: IProcessPropertyMap[T]): Promise<void> { }
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: HydraCommands.openAgentInTerminal,
			title: localize2('idra.openAgentInTerminal', "Open Agent in Terminal"),
			category: localize2('hydra.category', "Idra"),
			icon: Codicon.terminal,
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const agents = accessor.get(IHydraAgents);
		const piHost = accessor.get(IPiHostService);
		const terminalService = accessor.get(ITerminalService);
		const session = agents.focused;
		if (!session) {
			accessor.get(INotificationService).info(localize('idra.openAgentInTerminal.none', "Open an agent first, then open it in the terminal."));
			return;
		}
		const instance = await terminalService.createTerminal({
			config: {
				name: localize('idra.agentTerminal.name', "pi: agent"),
				icon: Codicon.terminal,
				isFeatureTerminal: true,
				customPtyImplementation: (id, cols, rows) => new AgentTerminalPty(id, session, cols, rows, piHost),
			},
		});
		terminalService.setActiveInstance(instance);
		await terminalService.revealTerminal(instance);
		instance.focus();
	}
});
