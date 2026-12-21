import { bindings, defineConfig, defineContainer, defineWorker, exports, triggers } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

/** Draws a stored PDF's pictures and first page; each call streams the PDF from R2 and keeps nothing. */
const pdfRender = defineContainer(() => ({
	name: 'newsence-core-pdfrender',
	schedulingPolicy: 'durable-object',
	/** Surfaces the renderer's stdout/stderr (pages it could not draw) in Workers Logs. */
	observability: { logs: { enabled: true } },
	images: {
		'pdf-render': { dockerfile: './containers/pdf-render/Dockerfile' },
	},
}));

export const coreWorker = defineWorker(() => ({
	name: 'newsence-core',
	compatibilityDate: '2026-10-01',
	entrypoint,
	workersDev: false,
	/**
	 * A vectors backfill of 500k resources runs 10k pages, each embedding and
	 * writing its Resources' vectors. Workflows count subrequests per
	 * instance, so keep headroom.
	 */
	limits: {
		cpuMs: 180000,
		subrequests: 5000000,
	},
	observability: {
		enabled: true,
		headSamplingRate: 1,
		logs: {
			enabled: true,
			headSamplingRate: 1,
			persist: true,
			invocationLogs: true,
		},
		traces: {
			enabled: true,
			persist: true,
			headSamplingRate: 0.05,
		},
	},
	triggers: [
		// Due monitors, derivations and stalled requests (every 5 minutes)
		triggers.scheduled({ schedule: '*/5 * * * *' }),
		/** The corpus vectors are a derived index; this Queue keeps them off canonical Resource Workflows and alone writes them. */
		triggers.queue({
			name: 'resource-search-sync',
			maxBatchSize: 10,
			maxBatchTimeout: 5,
			/** One batch at a time, so an older snapshot of a Resource never lands over a newer one. */
			maxConcurrency: 1,
			maxRetries: 3,
			/** A failing embedding model or index gets time to recover before the retries run out. */
			retryDelay: 30,
			/** Exhausted syncs stay inspectable and replayable instead of being dropped. */
			deadLetterQueue: 'resource-search-sync-dlq',
		}),
	],
	/**
	 * `AI_GATEWAY_ENVIRONMENT` — trusted deployment label attached to Gateway logs.
	 * System inference is pinned to the pre-created `core-ingest` Gateway at its
	 * domain call sites; local scripts override this label to `development`.
	 */
	env: {
		AI_GATEWAY_ENVIRONMENT: bindings.text('production'),
		/** Enables YouTube transcript/channel enrichment. */
		YOUTUBE_API_KEY: bindings.secret(),
		/** Enables exact paper metadata enrichment. */
		OPENALEX_API_KEY: bindings.secret(),
		/** Reads every PDF's body (Mistral OCR). */
		MISTRAL_API_KEY: bindings.secret(),
		/** Finds the named entities each original is about. */
		FASTINO_API_KEY: bindings.secret(),
		AI: bindings.ai({}),
		/** Headless browser fallback for JS-rendered or challenge-gated web pages. */
		BROWSER: bindings.browser(),
		/** Hyperdrive — PlanetScale PostgreSQL connection pooling. */
		HYPERDRIVE: bindings.hyperdrive({
			id: '5d7b16cf287e4dcc8b36d43461ccbf5c',
		}),
		/** Cloudflare Images — hosted resource previews and creator avatars. */
		IMAGES: bindings.images({}),
		/**
		 * Shared resource blob storage. The app worker owns uploaded blob
		 * lifecycle; Core reads uploaded PDFs to extract them.
		 */
		R2: bindings.r2({ name: 'newsence' }),
		RESOURCE_SEARCH_SYNC_QUEUE: bindings.queue({ name: 'resource-search-sync' }),
		/** The public corpus as bge-m3 vectors: one per Resource (`<id>:d`) plus its text's chunks (`<id>:<n>`). */
		CORPUS_VECTORS: bindings.vectorize({ name: 'newsence-corpus-vectors-v1' }),
		APP: bindings.worker({
			worker: 'newsence-web-tanstack',
			exportName: 'DomainRpc',
		}),
	},
	exports: {
		/** Code reaches these Durable Objects and Workflows through `exports` from `cloudflare:workers`. */
		PdfRender: exports.durableObject({ storage: 'sqlite', container: pdfRender }),
		PageFetcher: exports.durableObject({ storage: 'sqlite' }),
		ResourceProcessingV2Workflow: exports.workflow({
			name: 'newsence-resource-processing-v2',
			defaultRetention: { successRetention: '1 day', errorRetention: '7 days' },
		}),
		/** One attempt at a derivation: entities, or a reader-requested content translation. */
		ResourceDerivationWorkflow: exports.workflow({
			name: 'newsence-resource-derivation',
			defaultRetention: { successRetention: '1 day', errorRetention: '7 days' },
		}),
		/** Background automatic content translations, capped natively so a backlog never starves interactive work. */
		AutomaticTranslationWorkflow: exports.workflow({
			name: 'newsence-automatic-translation',
			concurrency: { limit: 200 },
			defaultRetention: { successRetention: '1 day', errorRetention: '7 days' },
		}),
		/** Writes every corpus Resource's vectors, a page per step. */
		CorpusVectorsBackfillWorkflow: exports.workflow({
			name: 'newsence-corpus-vectors-backfill',
			limits: { steps: 25000 },
		}),
		/** Moves files kept by content hash to the stored object that owns them; triggered once by hand. */
		StoredObjectsMigrationWorkflow: exports.workflow({
			name: 'newsence-stored-objects-migration',
			limits: { steps: 25000 },
		}),
	},
}));

export default defineConfig({ worker: coreWorker, containers: [pdfRender] });
