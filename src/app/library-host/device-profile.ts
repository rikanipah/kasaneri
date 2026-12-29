/** 本机设备配置：按测试版 / 正式版分别保存名称、端口和经 safeStorage 加密的同步口令。 */
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import { t } from '../../core/i18n';

export type DeviceProfile = { name: string; port: number; passphrase: string };

type StoredProfile = {
  version: 1;
  name: string;
  port: number;
  passphrase: { scheme: 'safeStorage'; data: string } | null;
};

const maxFileSize = 64 * 1024;

const integrityError = () => Error(t('资料库完整性校验失败。'));
const secureSaveError = () => Error(t('系统无法安全保存同步口令。'));

function validIdentity(value: unknown): value is { name: string; port: number; passphrase?: unknown } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { name, port } = value as { name?: unknown; port?: unknown };
  return (
    typeof name === 'string' &&
    name.trim().length > 0 &&
    name.length <= 80 &&
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535
  );
}

export function deviceProfileStore(
  stateDir: string,
  category: 'test' | 'formal',
  storage: Pick<typeof import('electron').safeStorage, 'isEncryptionAvailable' | 'encryptString' | 'decryptString'> & {
    getSelectedStorageBackend?: () => string;
  },
): { read: () => DeviceProfile | undefined; write: (value: DeviceProfile) => void } {
  if (category !== 'test' && category !== 'formal') throw integrityError();
  const file = join(stateDir, `device-profile-${category}.json`);

  return {
    read(): DeviceProfile | undefined {
      let info: Stats | undefined;
      try {
        info = lstatSync(file, { throwIfNoEntry: false });
      } catch {
        throw integrityError();
      }
      if (!info) return undefined;
      if (!info.isFile() || info.size > maxFileSize) throw integrityError();
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw integrityError();
        const record = parsed as { version?: unknown; name?: unknown; port?: unknown; passphrase?: unknown };
        if (record.version !== 1 || !validIdentity(record)) throw integrityError();
        const { name, port } = record as { name: string; port: number };
        let passphrase = '';
        if (record.passphrase !== null) {
          const encrypted = record.passphrase;
          if (!encrypted || typeof encrypted !== 'object' || Array.isArray(encrypted)) throw integrityError();
          const { scheme, data } = encrypted as { scheme?: unknown; data?: unknown };
          if (scheme !== 'safeStorage' || typeof data !== 'string' || !data) throw integrityError();
          const bytes = Buffer.from(data, 'base64');
          if (!bytes.length || bytes.toString('base64') !== data) throw integrityError();
          const decrypted = storage.decryptString(bytes);
          if (typeof decrypted !== 'string') throw integrityError();
          passphrase = decrypted;
        }
        return { name, port, passphrase };
      } catch {
        throw integrityError();
      }
    },

    write(value: DeviceProfile): void {
      if (!validIdentity(value) || typeof value.passphrase !== 'string') throw integrityError();
      const { name, port, passphrase } = value;
      let encrypted: Buffer | null = null;
      if (passphrase !== '') {
        try {
          if (
            !storage.isEncryptionAvailable() ||
            (process.platform === 'linux' && storage.getSelectedStorageBackend?.() === 'basic_text')
          )
            throw secureSaveError();
          const buffer = storage.encryptString(passphrase);
          if (!(buffer instanceof Uint8Array) || !buffer.length) throw secureSaveError();
          encrypted = Buffer.from(buffer);
        } catch {
          throw secureSaveError();
        }
      }
      const payload: StoredProfile = {
        version: 1,
        name,
        port,
        passphrase: encrypted ? { scheme: 'safeStorage', data: encrypted.toString('base64') } : null,
      };
      const serialized = JSON.stringify(payload);
      if (Buffer.byteLength(serialized) > maxFileSize) throw integrityError();
      try {
        mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        const temporary = join(stateDir, `.device-profile-${category}.${randomUUID()}.tmp`);
        try {
          writeFileSync(temporary, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true });
          chmodSync(temporary, 0o600);
          renameSync(temporary, file);
        } finally {
          try {
            unlinkSync(temporary);
          } catch {}
        }
      } catch {
        throw integrityError();
      }
    },
  };
}
