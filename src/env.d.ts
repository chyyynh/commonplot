import type { InferDurableNamespaces, InferEnv, InferMainModule, UnwrapConfig } from 'cf/config';
import type { coreWorker } from '../cloudflare.config.ts';

type CoreConfig = UnwrapConfig<typeof coreWorker>;
type CoreMain = InferMainModule<CoreConfig>;
type CoreBindings = InferEnv<CoreConfig>;

declare global {
	/** What Core calls on Web's `DomainRpc` binding; Web's `DomainRpc` implements this to keep signatures locked. */
	interface CoreAppRpc {
		saveImportedResources(requestIds: string[]): Promise<void>;
	}
	/** What Core will call on Web's `CoreEvents` once it is deployed, in place of `CoreAppRpc`; Web's class implements this. */
	interface CoreEventsRpc {
		requestsFulfilled(requestIds: string[]): Promise<void>;
	}
	/** Inferred from Core's config, not `Cloudflare.Env`: Web's program also type-checks this code. */
	type CoreEnv = Omit<CoreBindings, 'APP' | 'CORPUS_VECTORS'> & {
		APP: CoreBindings['APP'] & Rpc.Provider<CoreAppRpc>;
		/** The config types every Vectorize binding as the legacy index; this one is a V2 index. */
		CORPUS_VECTORS: Vectorize;
	};
	/** `ctx.exports` for Core's own classes; Durable Objects are also namespaces. */
	type CoreExports = {
		[K in keyof CoreMain]: LoopbackForExport<CoreMain[K]> &
			(K extends InferDurableNamespaces<CoreConfig>
				? CoreMain[K] extends (new (...args: never[]) => infer Instance extends Rpc.DurableObjectBranded)
					? DurableObjectNamespace<Instance>
					: never
				: unknown);
	};
}
