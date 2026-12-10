// Emscripten JS library: the host imports of clu_shim.c / clu_tz.c. Each forwards to the
// `cluHost` object LuaVm.ts sets on the module instance, so all host logic lives in TypeScript.
addToLibrary({
  host_monotonic_ms: () => Module['cluHost'].monotonicMilliseconds(),
  host_wall_seconds: () => Module['cluHost'].wallSeconds(),
  host_unwind_requested: () => (Module['cluHost'].isUnwindRequested() ? 1 : 0),
  host_call: (functionId, argumentsPointer, argumentsLength, resultPointerPointer) =>
    Module['cluHost'].call(functionId, argumentsPointer, argumentsLength, resultPointerPointer),
});
