/**
 * The keys a datagram may be encrypted with (port of the key handling in main/udp_server.c and
 * g_clu.project / g_clu.temp in main/clu_state.c).
 *
 * - broadcast: the Grenton key with the default broadcast IV (discovery, broadcast set_clu_ip);
 * - temporary: default_key(PIN) with the IV this CLU sent in its discovery answer. The firmware
 *   tries it twice, as "temp" and as "PIN" key, but both are the same key;
 * - project: set by req_set_key, persisted.
 */
import { randomBytes } from 'node:crypto';
import { CipherKey } from '../../CipherKey.js';
import { IV_BYTES } from '../../constants.js';

export const KeyKind = { broadcast: 'broadcast', temporary: 'temporary', project: 'project' } as const;
export type KeyKindValue = (typeof KeyKind)[keyof typeof KeyKind];

export interface CandidateKey {
  kind: KeyKindValue;
  key: CipherKey;
}

export class KeyRing {
  private _projectKey: CipherKey;
  private _temporaryKey: CipherKey | null = null;

  /**
   * @param onProjectKeyChanged persists a new project key (firmware clu_state_save_keys).
   */
  constructor(
    projectKey: CipherKey,
    private readonly _pin: Buffer,
    private readonly _onProjectKeyChanged: (projectKey: CipherKey) => void,
  ) {
    this._projectKey = projectKey;
  }

  get projectKey(): CipherKey {
    return this._projectKey;
  }

  /** Set by a discovery answer, dropped by req_set_key (firmware g_clu.has_temp). */
  get temporaryKey(): CipherKey | null {
    return this._temporaryKey;
  }

  /**
   * Keys in the order the firmware udp_task tries them: broadcast, temporary, project. The
   * temporary key only inside the setup window: outside it the PIN (on the label, IV sent in
   * clear by discovery) grants nothing.
   */
  candidateKeys(setupWindowOpen: boolean): CandidateKey[] {
    const candidates: CandidateKey[] = [{ kind: KeyKind.broadcast, key: CipherKey.DEFAULT_BROADCAST }];
    if (this._temporaryKey !== null && setupWindowOpen) {
      candidates.push({ kind: KeyKind.temporary, key: this._temporaryKey });
    }
    candidates.push({ kind: KeyKind.project, key: this._projectKey });
    return candidates;
  }

  /** Firmware on_discovery: the temporary key, with a fresh IV only the first time. */
  issueTemporaryKey(): CipherKey {
    this._temporaryKey ??= CipherKey.getInitialCipherKey(randomBytes(IV_BYTES), this._pin);
    return this._temporaryKey;
  }

  /** Firmware on_set_key: new project key + IV, temporary key dropped, persisted. */
  setProjectKey(projectKey: CipherKey): void {
    this._projectKey = projectKey;
    this._temporaryKey = null;
    this._onProjectKeyChanged(projectKey);
  }
}
