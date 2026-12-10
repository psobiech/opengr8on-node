/**
 * Runtime state that NVS holds on the ESP32 (TODO.md D5): one JSON file per name in the state
 * directory (runtime/state/<name>.json), written atomically (temp file + rename), so a crash
 * mid-write leaves the previous content.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STATE_FILE_MODE = 0o600;

export class StateStore {
  constructor(private readonly _directory: string) {}

  /**
   * The stored value, or undefined when there is none. A file that is not valid JSON counts as
   * missing (as an NVS key that fails to read) and is reported through @p onUnreadable.
   */
  read(name: string, onUnreadable?: (error: Error) => void): unknown {
    let text: string;
    try {
      text = readFileSync(this._filePath(name), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      onUnreadable?.(error as Error);
      return undefined;
    }
  }

  write(name: string, value: unknown): void {
    mkdirSync(this._directory, { recursive: true });
    const filePath = this._filePath(name);
    const temporaryPath = `${filePath}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: STATE_FILE_MODE });
    renameSync(temporaryPath, filePath);
  }

  private _filePath(name: string): string {
    if (!/^[a-z][a-z0-9_-]*$/i.test(name)) throw new Error(`invalid state name: ${name}`);
    return join(this._directory, `${name}.json`);
  }
}
