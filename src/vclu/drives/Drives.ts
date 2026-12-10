/**
 * CLU drives as host directories. The firmware keeps a:\ on FAT with long file names: names match
 * case-insensitively and keep the case they were created with, so MAIN.LUA's `require "user"`
 * finds the USER.LUA OM uploaded. The host file system is case-sensitive; resolveDriveFileName
 * gives it the FAT lookup.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { LuaMount } from '../runtime/lua-wasm/LuaVm.js';

/** a:\ inside the Lua VM (firmware: CLU_FS_ROOT "/a"); also __clu.root. */
export const A_DRIVE_VIRTUAL_PATH = '/a';

export function aDriveMount(aDriveDirectory: string): LuaMount {
  return { virtualPath: A_DRIVE_VIRTUAL_PATH, hostDirectory: aDriveDirectory, resolveName: resolveDriveFileName };
}

/** The existing entry of @p directory whose name equals @p requestedName ignoring case, else the name as given. */
export function resolveDriveFileName(directory: string, requestedName: string): string {
  if (existsSync(join(directory, requestedName))) return requestedName;
  const folded = requestedName.toUpperCase();
  try {
    return readdirSync(directory).find((entryName) => entryName.toUpperCase() === folded) ?? requestedName;
  } catch {
    return requestedName; // no such directory: the lookup fails as it would without folding
  }
}
