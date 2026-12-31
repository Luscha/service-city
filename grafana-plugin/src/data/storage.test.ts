import { emptyRegistry, loadRegistry, registryKey, saveRegistry } from './registry';
import { legacyStorageKey, readMigrated, storageKey } from './storage';

beforeEach(() => window.localStorage.clear());

const OLD = 'service-city:registry:dash:4';
const REG = { v: 1, services: [{ n: 'checkout', k: 'api', t: 2 }, { n: 'db' }] };

describe('storage keys', () => {
  it('every key starts with the plugin id', () => {
    expect(registryKey('dash', 4)).toBe('luscha-servicecity-panel:registry:dash:4');
    expect(storageKey('rows', undefined, 1)).toBe('luscha-servicecity-panel:rows:no-dashboard:1');
    expect(legacyStorageKey('registry', registryKey('dash', 4))).toBe(OLD);
    expect(legacyStorageKey('registry', 'something-else')).toBeNull();
  });

  it('moves a registry from the old key once: read old, write new, remove old', () => {
    window.localStorage.setItem(OLD, JSON.stringify(REG));
    expect(loadRegistry(registryKey('dash', 4))).toEqual(REG);
    expect(window.localStorage.getItem(OLD)).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(registryKey('dash', 4))!)).toEqual(REG);
    expect(loadRegistry(registryKey('dash', 4))).toEqual(REG);
  });

  it('prefers the new key and leaves an old leftover alone', () => {
    const key = registryKey('dash', 4);
    saveRegistry(key, { v: 1, services: [{ n: 'new' }] });
    window.localStorage.setItem(OLD, JSON.stringify(REG));
    expect(loadRegistry(key).services.map((e) => e.n)).toEqual(['new']);
  });

  it('keeps the old copy when the new one cannot be written', () => {
    window.localStorage.setItem(OLD, JSON.stringify(REG));
    const spy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(readMigrated('registry', registryKey('dash', 4))).toBe(JSON.stringify(REG));
    spy.mockRestore();
    expect(window.localStorage.getItem(OLD)).not.toBeNull();
  });

  it('gives an empty registry when nothing is stored or storage is blocked', () => {
    expect(loadRegistry(registryKey('dash', 9))).toEqual(emptyRegistry());
    const spy = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(loadRegistry(registryKey('dash', 4))).toEqual(emptyRegistry());
    spy.mockRestore();
  });
});
