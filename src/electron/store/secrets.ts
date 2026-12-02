import type { AppDb } from './db';
export interface SecretCodec { encrypt(value:string):Buffer; decrypt(value:Buffer):string; }
/** OS-encrypted durable storage, with an explicit session-only fallback. Never writes plaintext. */
export class SecretStore {
  private session = new Map<string,string>();
  constructor(private db:AppDb, private codec?:SecretCodec) {}
  get persistent():boolean { return !!this.codec; }
  hasStored(key:string):boolean {
    return !!this.db.get('SELECT 1 FROM meta WHERE key = ?',[`secret:${key}`]);
  }
  hasUnreadableStored(key:string):boolean {
    const stored=this.storedValue(key);
    return stored!==undefined && this.decrypt(stored)===undefined;
  }
  get(key:string):string|undefined {
    if(this.session.has(key)) return this.session.get(key);
    const stored=this.storedValue(key);
    return stored===undefined ? undefined : this.decrypt(stored);
  }
  private storedValue(key:string):string|undefined {
    return this.db.get<{value:string}>('SELECT value FROM meta WHERE key = ?',[`secret:${key}`])?.value;
  }
  private decrypt(stored:string):string|undefined {
    if(!this.codec) return undefined;
    try { return this.codec.decrypt(Buffer.from(stored,'base64')); } catch { return undefined; }
  }
  set(key:string,value:string):void {
    this.session.set(key,value);
    if(this.codec) this.db.run('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)',[`secret:${key}`,this.codec.encrypt(value).toString('base64')]);
  }
  /** Persist vault mutations before a caller publishes its dependent configuration. */
  flushSync():void { this.db.flushSync(); }
  delete(key:string):void { this.session.delete(key);this.db.run('DELETE FROM meta WHERE key = ?',[`secret:${key}`]); }
}
