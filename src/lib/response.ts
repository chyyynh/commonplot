import { NonRetryableError } from 'cloudflare:workflows';
import type { z } from 'zod';

// How our fetches introduce themselves to sources that ask for a contact.
const CRAWLER_SITE = 'https://www.commonplot.co';
export const CRAWLER_CONTACT = 'hello@commonplot.co';
const DEFAULT_MAX_JSON_BYTES = 8 * 1024 * 1024;

/** An identifying User-Agent: product token, site and contact inbox. */
export const crawlerUserAgent = (product = 'commonplot') => `${product}/1.0 (+${CRAWLER_SITE}; mailto:${CRAWLER_CONTACT})`;
/** Browser-like User-Agent for web pages and feeds that block default crawler tokens. */
export const BROWSER_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';

export function limitByteStream(input: ReadableStream<Uint8Array>, maxBytes: number, error: () => Error): ReadableStream<Uint8Array> {
	let byteLength = 0;
	return input.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				byteLength += chunk.byteLength;
				if (byteLength > maxBytes) throw error();
				controller.enqueue(chunk);
			},
		}),
	);
}

export async function readBoundedBytes(response: Response, maxBytes: number, label: string, permanent = false): Promise<ArrayBuffer> {
	const tooLarge = () => new (permanent ? NonRetryableError : Error)(`${label} exceeded ${maxBytes} bytes`);
	const declaredLength = Number(response.headers.get('content-length'));
	if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
		await response.body?.cancel();
		throw tooLarge();
	}
	if (!response.body) return new ArrayBuffer(0);
	return new Response(limitByteStream(response.body, maxBytes, tooLarge)).arrayBuffer();
}

export async function readBoundedResponseText(response: Response, maxBytes: number, label: string, permanent = false): Promise<string> {
	return new TextDecoder().decode(await readBoundedBytes(response, maxBytes, label, permanent));
}

/** Statuses a provider documents as permanent: listed, or matched by a predicate. */
type PermanentStatuses = readonly number[] | ((status: number) => boolean);

/** A failed HTTP status's error: permanent statuses never retry, every other one does. */
export function statusError(status: number, permanent: PermanentStatuses, message: string): Error {
	const isPermanent = typeof permanent === 'function' ? permanent(status) : permanent.includes(status);
	return isPermanent ? new NonRetryableError(message) : new Error(message);
}

/** Discard a failed response's body and classify its status. */
export async function responseError(response: Response, permanent: PermanentStatuses, message: string): Promise<Error> {
	await response.body?.cancel();
	return statusError(response.status, permanent, message);
}

type FetchOptions = RequestInit & {
	label: string;
	timeoutMs: number;
	permanent?: PermanentStatuses;
	missing?: readonly number[];
	errorBody?: boolean;
};

/**
 * A provider request that resolves to an ok response. A `missing` status is the provider's answer that there is nothing
 * to read (no such record, nothing changed, nothing new) and resolves to null, whatever its class: 404, 304 and 204 all
 * say it. Any other failure throws, permanent only for a `permanent` status, and names a `Retry-After` the provider sent.
 */
export async function fetchOk(url: string | URL, options: FetchOptions & { missing: readonly number[] }): Promise<Response | null>;
export async function fetchOk(url: string | URL, options: FetchOptions): Promise<Response>;
export async function fetchOk(
	url: string | URL,
	{ label, timeoutMs, permanent = [], missing = [], errorBody = false, ...init }: FetchOptions,
) {
	const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
	if (missing.includes(response.status)) {
		await response.body?.cancel();
		return null;
	}
	if (response.ok) return response;
	const retryAfter = response.headers.get('retry-after')?.slice(0, 100);
	const detail = errorBody ? (await readBoundedResponseText(response, 4_096, label).catch(() => '')).slice(0, 300) : '';
	if (!errorBody) await response.body?.cancel();
	throw statusError(
		response.status,
		permanent,
		`${label} failed with HTTP ${response.status}${retryAfter ? `; retry_after=${retryAfter}` : ''}${detail ? `: ${detail}` : ''}`,
	);
}

type FetchJsonOptions = FetchOptions & { maxBytes?: number; permanentLimit?: boolean };

/** Fetch a JSON provider response with a byte limit and validate it with `schema`. */
export async function fetchJson<Schema extends z.ZodType>(
	url: string | URL,
	schema: Schema,
	options: FetchJsonOptions & { missing: readonly number[] },
): Promise<z.output<Schema> | null>;
export async function fetchJson<Schema extends z.ZodType>(
	url: string | URL,
	schema: Schema,
	options: FetchJsonOptions,
): Promise<z.output<Schema>>;
export async function fetchJson<Schema extends z.ZodType>(
	url: string | URL,
	schema: Schema,
	{ maxBytes = DEFAULT_MAX_JSON_BYTES, permanentLimit = false, ...options }: FetchJsonOptions,
): Promise<z.output<Schema> | null> {
	const response = await fetchOk(url, { ...options, missing: options.missing ?? [] });
	if (!response) return null;
	return schema.parse(JSON.parse(await readBoundedResponseText(response, maxBytes, options.label, permanentLimit)));
}

/** A thrown value's message, for logs and stored errors. */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A thrown value's message led by its error name, so a stored failure says what kind it was. */
export function namedErrorMessage(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
