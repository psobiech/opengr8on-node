// Types of the Emscripten module built by native/lua-wasm/build.sh (lua53.mjs), as used by LuaVm.ts.

export interface LuaModuleHost {
  monotonicMilliseconds(): number;
  wallSeconds(): number;
  isUnwindRequested(): boolean;
  call(functionId: number, argumentsPointer: number, argumentsLength: number, resultPointerPointer: number): number;
}

/** FS.mount options of NODEFS; resolveName is ours, read back by the patched lookup (LuaVm.ts). */
export interface NodeFileSystemMountOptions {
  root: string;
  resolveName?: (parentHostDirectory: string, requestedName: string) => string;
}

export interface EmscriptenNode {
  mount: { opts: NodeFileSystemMountOptions };
}

export interface EmscriptenFileSystem {
  mkdirTree(path: string): void;
  mount(type: unknown, options: NodeFileSystemMountOptions, mountPoint: string): void;
  unmount(mountPoint: string): void;
}

export interface NodeFileSystem {
  node_ops: { lookup(parent: EmscriptenNode, name: string): EmscriptenNode };
  realPath(node: EmscriptenNode): string;
}

export interface LuaModule {
  HEAPU8: Uint8Array;
  FS: EmscriptenFileSystem;
  NODEFS: NodeFileSystem;
  UTF8ToString(pointer: number, maxBytesToRead?: number): string;
  stringToUTF8(text: string, pointer: number, maxBytesToWrite: number): void;
  lengthBytesUTF8(text: string): number;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _clu_vm_new(memoryLimitBytes: number): number;
  _clu_vm_close(): void;
  _clu_vm_register_function(namePointer: number, functionId: number): number;
  _clu_vm_set_clu_field(namePointer: number, valuePointer: number, valueLength: number): number;
  _clu_vm_run_chunk(sourcePointer: number, sourceLength: number, chunkNamePointer: number): number;
  _clu_vm_run_file(pathPointer: number): number;
  _clu_vm_last_error(): number;
  _clu_vm_eval(
    expressionPointer: number,
    fromAddressPointer: number,
    outputPointer: number,
    capacity: number,
    timeLimitMs: number,
  ): number;
  _clu_vm_set_zone(rulePointer: number): number;
}

export interface LuaModuleOptions {
  cluHost: LuaModuleHost;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}

export default function createLuaModule(options: LuaModuleOptions): Promise<LuaModule>;
