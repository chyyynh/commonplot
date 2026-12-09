// The Workers bundler imports a .wasm file as a compiled module.
declare module '*.wasm' {
	const module: WebAssembly.Module;
	export default module;
}
