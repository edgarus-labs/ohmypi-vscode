import * as vscode from "vscode";
import type { ConnectionStatus, Disposable, Logger, OmpServiceApi, SessionBinding, SessionView } from "../omp/api";
import { isSupersededError } from "../omp/api";
import { deferred } from "../shared/deferred";
import { errorMessage } from "../shared/errors";
import { openOmpSettings } from "./commands";

/** A surface that follows the current service (`undefined` while there is none). */
export interface ServiceConsumer {
	setService(service: OmpServiceApi | undefined): void;
}

export interface ServiceSupervisorOptions {
	/** Builds a service from the current settings; throws when OMP cannot be used. */
	create(): OmpServiceApi;
	consumers: readonly ServiceConsumer[];
	/** Shows on every surface why there is no service. */
	showUnavailable(message: string): void;
	/** Session to bind when OMP starts without an explicit choice; `preferred` wins while its file exists. */
	resumeOptions(preferred?: string): SessionBinding | undefined;
	onSession(session: SessionView): void;
	logger: Logger;
	output: { show(preserveFocus?: boolean): void };
}

const RESTRICTED_MESSAGE = "OMP is disabled in Restricted Mode because it runs commands and edits files in this workspace. Trust the workspace to start OMP.";
const STOPPED_MESSAGE = "OMP was stopped because the extension is shutting down.";

/**
 * Owns the OMP service: creation from settings, start, restart, recreation and teardown.
 * Restarts and recreations run one at a time; OMP never runs in an untrusted workspace.
 */
export class ServiceSupervisor implements vscode.Disposable {
	private current: OmpServiceApi | undefined;
	/** Start or restart of the current service requested here and not settled yet. */
	private starting: Promise<void> | undefined;
	/** Restart or recreation in progress; the next one waits for it. */
	private changing: Promise<void> | undefined;
	/** In-flight stop whose teardown must finish before another stop or shutdown completes. */
	private stopping: Promise<void> | undefined;
	/** Resolvers waiting on an automatic restart, woken when the supervisor stops or disposes. */
	private readonly restartWaiters = new Set<() => void>();
	private subscriptions: Disposable[] = [];
	private readonly trustSubscription: vscode.Disposable;
	/** Set by `shutdown()`/`dispose()`; no service is created afterwards. */
	private disposed = false;
	/** Why the last attempt to build the service failed; cleared once one is built. */
	private unavailableReason: string | undefined;
	/**
	 * The service was built with no workspace folder open and has not started yet. Its working directory
	 * comes from the editor active when it was built, so it is built again when OMP first starts.
	 */
	private builtAhead = false;

	constructor(private readonly options: ServiceSupervisorOptions) {
		void this.setContext("omp.busy", false);
		void this.setContext("omp.hasThinkingLevels", false);
		this.trustSubscription = vscode.workspace.onDidGrantWorkspaceTrust(() => {
			if (!this.current) this.initialize();
		});
	}

	get service(): OmpServiceApi | undefined {
		return this.current;
	}

	/** Creates the service and starts it according to `omp.startup`; without a workspace folder OMP waits for the first command. */
	initialize(): void {
		if (!this.createService()) return;
		if (!vscode.workspace.workspaceFolders?.length) {
			this.builtAhead = true;
			this.options.logger.info("No workspace folder is open: OMP starts on the first command");
			return;
		}
		const startup = vscode.workspace.getConfiguration("omp").get<string>("startup", "resumeLast");
		if (startup === "manual") {
			this.options.logger.info("Startup mode manual: OMP starts on the first command");
			return;
		}
		this.startInBackground(startup === "newSession" ? { newSession: true } : this.options.resumeOptions());
	}

	private createService(): boolean {
		this.builtAhead = false;
		if (this.disposed) return false;
		if (!vscode.workspace.isTrusted) {
			this.unavailableReason = RESTRICTED_MESSAGE;
			this.options.logger.info(RESTRICTED_MESSAGE);
			this.options.showUnavailable(RESTRICTED_MESSAGE);
			return false;
		}
		let service: OmpServiceApi;
		try {
			service = this.options.create();
		} catch (error) {
			this.markUnavailable(errorMessage(error));
			return false;
		}
		this.unavailableReason = undefined;
		this.current = service;
		this.subscriptions = [
			service.onDidChangeSession(session => this.onSessionChanged(session)),
			service.onDidChangeConnection(status => this.onConnectionChanged(status)),
		];
		for (const consumer of this.options.consumers) consumer.setService(service);
		return true;
	}

	private markUnavailable(message: string): void {
		this.unavailableReason = message;
		this.options.logger.error(`OMP not available: ${message}`);
		this.options.showUnavailable(message);
		void vscode.window.showErrorMessage(`oh-my-pi: ${message}`, "Open Settings").then(choice => {
			if (choice === "Open Settings") return openOmpSettings();
		});
	}

	/** Builds the service built ahead of its first start again, so OMP runs in the folder of the editor active now. */
	private rebuildBuiltAhead(): void {
		const stale = this.current;
		this.current = undefined;
		this.subscriptions.forEach(subscription => {
			subscription.dispose();
		});
		this.subscriptions = [];
		for (const consumer of this.options.consumers) consumer.setService(undefined);
		stale?.dispose();
		this.createService();
	}

	private onSessionChanged(session: SessionView): void {
		void this.setContext("omp.busy", session.phase !== "idle");
		void this.setContext("omp.hasThinkingLevels", session.availableThinkingLevels.length > 0);
		this.options.onSession(session);
	}

	/** A start or restart requested here reports its own failure; any other failure means OMP stopped on its own. */
	private onConnectionChanged(status: ConnectionStatus): void {
		if (status.state !== "failed" || this.starting) return;
		void vscode.window.showErrorMessage(`OMP stopped: ${status.detail ?? "unknown reason"}`, "Restart", "Show Log").then(choice => {
			if (choice === "Restart") this.restart().catch(error => this.reportStartFailure(error));
			else if (choice === "Show Log") this.options.output.show(true);
		});
	}

	private setContext(key: string, value: unknown): Thenable<unknown> {
		return vscode.commands.executeCommand("setContext", key, value);
	}

	/** True when OMP has not been started (manual startup or after a failure). */
	needsStart(): boolean {
		const state = this.current?.connection.state;
		return !this.starting && (state === "stopped" || state === "failed");
	}

	private startInBackground(options: SessionBinding | undefined): void {
		this.start(options).catch(error => this.reportStartFailure(error));
	}

	private async reportStartFailure(error: unknown): Promise<void> {
		if (isSupersededError(error)) {
			this.options.logger.info("OMP start was superseded by a restart or stop");
			return;
		}
		this.options.logger.error("OMP failed to start", error);
		const choice = await vscode.window.showErrorMessage(`OMP failed to start: ${errorMessage(error)}`, "Show Log", "Open Settings");
		if (choice === "Show Log") this.options.output.show(true);
		else if (choice === "Open Settings") await openOmpSettings();
	}

	private start(options: SessionBinding | undefined): Promise<void> {
		const service = this.current;
		if (!service) return Promise.reject(new Error(this.unavailableMessage()));
		return this.track(service.start(options));
	}

	private track(launch: Promise<void>): Promise<void> {
		const tracked = launch.finally(() => {
			if (this.starting === tracked) this.starting = undefined;
		});
		this.starting = tracked;
		return tracked;
	}

	/**
	 * The running service. Starts OMP when it is not running, with `options` or else the current (or last)
	 * session; waits for a restart, recreation or automatic restart in progress. A service built ahead of its
	 * first start is replaced before this returns, so the consumers already hold the service OMP starts with.
	 */
	ensureService(options?: SessionBinding): Promise<OmpServiceApi> {
		return this.ensureServiceWith(
			service => options ?? this.options.resumeOptions(service.session.sessionFile),
			() => undefined,
		);
	}

	/** Starts OMP in a fresh session when stopped, or switches the running service to a new session. */
	async newSession(): Promise<void> {
		let startedFresh = false;
		const service = await this.ensureServiceWith(
			() => {
				startedFresh = true;
				return { newSession: true };
			},
			() => {
				startedFresh = false;
			},
		);
		if (!startedFresh) await service.newSession();
	}

	private async ensureServiceWith(startOptions: (service: OmpServiceApi) => SessionBinding | undefined, onLoop: () => void): Promise<OmpServiceApi> {
		for (;;) {
			if (this.disposed) throw new Error(this.unavailableMessage());
			const service = this.current;
			if (!service) {
				if (!this.changing) throw new Error(this.unavailableMessage());
				await this.changing.catch(() => undefined);
				onLoop();
				continue;
			}
			if (this.builtAhead && this.needsStart()) {
				this.rebuildBuiltAhead();
				onLoop();
				continue;
			}
			if (!this.starting && service.connection.state === "restarting") {
				await this.restarted(service);
				onLoop();
				continue;
			}
			const launch = this.needsStart() ? this.start(startOptions(service)) : this.starting;
			if (!launch) return service;
			try {
				await launch;
				if (this.disposed) throw new Error(this.unavailableMessage());
				if (this.current === service && !this.needsStart()) return service;
				onLoop();
			} catch (error) {
				onLoop();
				if (!isSupersededError(error)) throw error;
				if (this.starting) continue;
				if (!this.changing) throw error;
				await this.changing.catch(() => undefined);
			}
		}
	}

	/** Why there is no service to hand out. */
	private unavailableMessage(): string {
		if (this.disposed) return STOPPED_MESSAGE;
		return this.unavailableReason ?? "OMP is not available";
	}

	/** Resolves once an automatic restart of `service` is over, or when the supervisor stops. */
	private restarted(service: OmpServiceApi): Promise<void> {
		const done = deferred<void>();
		const wake = () => {
			this.restartWaiters.delete(wake);
			subscription.dispose();
			done.resolve();
		};
		const subscription = service.onDidChangeConnection(status => {
			if (status.state === "restarting") return;
			wake();
		});
		this.restartWaiters.add(wake);
		return done.promise;
	}

	/** Restarts OMP; a restart requested while one runs joins it. */
	restart(): Promise<void> {
		return this.changing ?? this.change(() => this.restartNow());
	}

	private async restartNow(): Promise<void> {
		if (this.builtAhead && this.needsStart()) {
			this.rebuildBuiltAhead();
			if (this.current) await this.start(this.options.resumeOptions());
			return;
		}
		const service = this.current;
		if (!service) {
			if (this.createService()) this.startInBackground(this.options.resumeOptions());
			return;
		}
		if (this.needsStart()) {
			await this.start(this.options.resumeOptions());
			return;
		}
		try {
			await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Restarting OMP" }, () => this.track(service.restart()));
		} catch (error) {
			if (!isSupersededError(error)) throw error;
			this.options.logger.info("OMP restart was superseded by a stop");
		}
	}

	/** Rebuilds the service with fresh settings, keeping the current session; waits for a running restart first. */
	recreate(): Promise<void> {
		return this.change(async () => {
			const sessionFile = this.current?.session.sessionFile;
			await this.stop();
			if (!this.createService()) return;
			this.startInBackground(this.options.resumeOptions(sessionFile));
		});
	}

	private change(run: () => Promise<void>): Promise<void> {
		const previous = this.changing;
		const next = (async () => {
			if (previous) await previous.catch(() => undefined);
			await run();
		})();
		const tracked = next.finally(() => {
			if (this.changing === tracked) this.changing = undefined;
		});
		this.changing = tracked;
		return tracked;
	}

	async stop(): Promise<void> {
		const service = this.current;
		this.current = undefined;
		this.starting = undefined;
		this.subscriptions.forEach(subscription => {
			subscription.dispose();
		});
		this.subscriptions = [];
		this.wakeRestartWaiters();
		void this.setContext("omp.busy", false);
		void this.setContext("omp.hasThinkingLevels", false);
		if (service) {
			for (const consumer of this.options.consumers) consumer.setService(undefined);
		}
		const previous = this.stopping;
		if (!service) {
			await previous;
			return;
		}
		const stopping = (async () => {
			await previous?.catch(() => undefined);
			try {
				await service.stop();
			} finally {
				service.dispose();
			}
		})();
		const tracked = stopping.finally(() => {
			if (this.stopping === tracked) this.stopping = undefined;
		});
		this.stopping = tracked;
		await tracked;
	}

	/** Stops OMP for good: a restart or recreation still in progress creates no new service. */
	shutdown(): Promise<void> {
		this.disposed = true;
		return this.stop();
	}

	dispose(): void {
		this.disposed = true;
		const service = this.current;
		this.current = undefined;
		this.subscriptions.forEach(subscription => {
			subscription.dispose();
		});
		this.wakeRestartWaiters();
		this.trustSubscription.dispose();
		service?.dispose();
	}

	private wakeRestartWaiters(): void {
		for (const wake of [...this.restartWaiters]) wake();
		this.restartWaiters.clear();
	}
}
