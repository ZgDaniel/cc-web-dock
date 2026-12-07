import type { Block } from "@claudedock/shared";

export const MAX_CACHED_BLOCKS = 300;

/** 纯函数：只保留最近 N 个块（按 order/seq 排序后取尾部）。 */
export function trimBlocks(blocks: Block[], max = MAX_CACHED_BLOCKS): Block[] {
  const sorted = [...blocks].sort((a, b) => a.order - b.order || a.seq - b.seq);
  return sorted.length <= max ? sorted : sorted.slice(sorted.length - max);
}

export interface BlockCache {
  load(sessionId: string): Promise<Block[]>;
  loadAll(): Promise<Record<string, Block[]>>;
  save(sessionId: string, blocks: Block[]): Promise<void>;
  delete(sessionId: string): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryBlockCache implements BlockCache {
  private map = new Map<string, Block[]>();
  async load(sessionId: string): Promise<Block[]> { return this.map.get(sessionId) ?? []; }
  async loadAll(): Promise<Record<string, Block[]>> { return Object.fromEntries(this.map); }
  async save(sessionId: string, blocks: Block[]): Promise<void> { this.map.set(sessionId, trimBlocks(blocks)); }
  async delete(sessionId: string): Promise<void> { this.map.delete(sessionId); }
  async clear(): Promise<void> { this.map.clear(); }
}

const DB_NAME = "cd-cache";
const STORE = "blocks";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<unknown>): Promise<T> {
  return openDb().then((db) => new Promise<T>((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = run(t.objectStore(STORE));
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error);
    t.oncomplete = () => db.close();
    t.onerror = () => reject(t.error);
  }));
}

export class IdbBlockCache implements BlockCache {
  async load(sessionId: string): Promise<Block[]> {
    const v = await tx<Block[] | undefined>("readonly", (s) => s.get(sessionId) as IDBRequest<unknown>);
    return Array.isArray(v) ? v : [];
  }
  async loadAll(): Promise<Record<string, Block[]>> {
    const keys = await tx<IDBValidKey[]>("readonly", (s) => s.getAllKeys() as IDBRequest<unknown>);
    const out: Record<string, Block[]> = {};
    for (const k of keys) { const v = await this.load(String(k)); if (v.length) out[String(k)] = v; }
    return out;
  }
  async save(sessionId: string, blocks: Block[]): Promise<void> {
    await tx("readwrite", (s) => s.put(trimBlocks(blocks), sessionId) as IDBRequest<unknown>);
  }
  async delete(sessionId: string): Promise<void> {
    await tx("readwrite", (s) => s.delete(sessionId) as IDBRequest<unknown>);
  }
  async clear(): Promise<void> { await tx("readwrite", (s) => s.clear() as IDBRequest<unknown>); }
}

/** IndexedDB 不可用时退回内存。 */
function createBlockCache(): BlockCache {
  try {
    if (typeof indexedDB === "undefined") return new MemoryBlockCache();
    return new IdbBlockCache();
  } catch { return new MemoryBlockCache(); }
}

let sharedCache: BlockCache | null = null;
/** 应用级共享块缓存单例，替代 window.__cdCache 隐式全局挂件 */
export function getBlockCache(): BlockCache {
  if (!sharedCache) sharedCache = createBlockCache();
  return sharedCache;
}
