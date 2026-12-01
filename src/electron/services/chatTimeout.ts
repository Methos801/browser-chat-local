import type {AppSettings} from "../ipc";
import type {ChatWait} from "../runTypes";

/** Node's timer accepts a signed 32-bit millisecond interval. Zero means Stop controls the wait. */
export const MAX_CHAT_TIMEOUT_MS=2_147_483_647;
export const LEGACY_DEFAULT_TIMEOUT_MS=180_000;

/** Convert a positive decimal seconds field without rounding away sub-millisecond input. */
export function parseChatTimeoutSeconds(input:string):number|undefined {
  const match=/^(\d*)(?:\.(\d{1,3}))?$/.exec(input.trim());
  if(!match||(!match[1]&&!match[2]))return;
  const ms=Number(match[1])*1000+Number((match[2]??"").padEnd(3,"0"));
  if(Number.isSafeInteger(ms)&&ms>=1&&ms<=MAX_CHAT_TIMEOUT_MS)return ms;
}

export function resolveChatTimeout(settings:Pick<AppSettings,"chatTimeoutMs"|"timeoutMs"|"timeoutConfigured">,primaryTimeout?:number,primaryConfigured=false):ChatWait{
  if(settings.chatTimeoutMs!==undefined)return {timeoutMs:settings.chatTimeoutMs,source:"chat"};
  if(primaryTimeout!==undefined&&(primaryConfigured||primaryTimeout!==LEGACY_DEFAULT_TIMEOUT_MS))return {timeoutMs:primaryTimeout,source:"primary"};
  if(settings.timeoutConfigured||settings.timeoutMs!==LEGACY_DEFAULT_TIMEOUT_MS)return {timeoutMs:settings.timeoutMs,source:"general"};
  return {timeoutMs:0,source:"default"};
}
