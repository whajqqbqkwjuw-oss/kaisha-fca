'use strict';
const { URL } = require('node:url');
function defaultPath(path) { if (!path || path[0] !== '/' || path === '/') return '/'; const i=path.lastIndexOf('/'); return i <= 0 ? '/' : path.slice(0,i); }
function normalizeCookieRecord(c, fallbackUrl) {
  if (!c || typeof c !== 'object') return null;
  const name=c.name||c.key;
  if (typeof name!=='string'||!name||typeof c.value!=='string') return null;
  let u=null; try { if(fallbackUrl) u=new URL(fallbackUrl); } catch {}
  const supplied=typeof c.domain==='string'&&c.domain;
  const domain=supplied?c.domain.toLowerCase().replace(/^\./,''):(u?u.hostname.toLowerCase():'');
  if(!domain) return null;
  return {name,value:c.value,domain,hostOnly:c.hostOnly===undefined?!supplied:Boolean(c.hostOnly),path:typeof c.path==='string'&&c.path.startsWith('/')?c.path:(u?defaultPath(u.pathname):'/'),secure:Boolean(c.secure),httpOnly:Boolean(c.httpOnly),expires:c.expires!==null&&c.expires!==undefined&&Number.isFinite(Number(c.expires))?Number(c.expires):(c.expirationDate?Number(c.expirationDate)*1000:null),sameSite:c.sameSite||null};
}
function parseSetCookie(header, requestUrl) {
  const parts=String(header).split(';'), first=parts.shift().trim(), i=first.indexOf('=');
  if(i<=0) return null;
  let u; try {u=new URL(requestUrl);} catch {return null;}
  const attrs=new Map();
  for(const part of parts){const n=part.indexOf('='),k=(n<0?part:part.slice(0,n)).trim().toLowerCase();if(k)attrs.set(k,n<0?'':part.slice(n+1).trim());}
  const supplied=attrs.get('domain'),domain=supplied?supplied.toLowerCase().replace(/^\./,''):u.hostname.toLowerCase(),host=u.hostname.toLowerCase();
  if(supplied&&host!==domain&&!host.endsWith('.'+domain)) return null;
  let expires=null;
  if(attrs.has('max-age')){const n=Number.parseInt(attrs.get('max-age'),10);if(Number.isFinite(n))expires=Date.now()+n*1000;}
  else if(attrs.has('expires')){const n=Date.parse(attrs.get('expires'));if(Number.isFinite(n))expires=n;}
  return {name:first.slice(0,i).trim(),value:first.slice(i+1),domain,hostOnly:!supplied,path:attrs.get('path')?.startsWith('/')?attrs.get('path'):defaultPath(u.pathname),secure:attrs.has('secure'),httpOnly:attrs.has('httponly'),expires,sameSite:attrs.get('samesite')||null};
}
function selectCookies(records,targetUrl,now=Date.now()){
 const u=new URL(targetUrl),host=u.hostname.toLowerCase(),path=u.pathname||'/';
 return (Array.isArray(records)?records:[]).map(c=>normalizeCookieRecord(c)).filter(c=>c&&(c.hostOnly?host===c.domain:(host===c.domain||host.endsWith('.'+c.domain)))&&(path===c.path||(path.startsWith(c.path)&&(c.path.endsWith('/')||path[c.path.length]==='/')))&&(!c.secure||u.protocol==='https:'||u.protocol==='wss:')&&(c.expires===null||c.expires>now)).sort((a,b)=>b.path.length-a.path.length);
}
function cookieHeader(records,targetUrl){return selectCookies(records,targetUrl).map(c=>c.name+'='+c.value).join('; ');}
/**
 * Builds a Cookie header from scoped records plus the flat cookie jar.
 *
 * Records carry domain/path/secure scoping; the jar is the authoritative
 * name→value map of the session. A cookie can therefore be present in the jar
 * while having no record (for example an appstate entry exported without a
 * `domain`), and sending only the records would silently drop that cookie - for
 * a session token that means the request is unauthenticated. Cookies that do
 * have a record keep their scoping and are never duplicated by the fallback.
 *
 * @param {Array<object>} records
 * @param {Record<string,string>} jar
 * @param {string} targetUrl
 * @returns {string}
 */
function cookieHeaderWithFallback(records,jar,targetUrl){
 const normalized=(Array.isArray(records)?records:[]).map(record=>{try{return normalizeCookieRecord(record);}catch{return null;}}).filter(Boolean);
 const scoped=cookieHeader(normalized,targetUrl);
 // A cookie that has any usable record is governed by that record's scope: it is
 // either sent by the header above or deliberately excluded for this target. Only
 // cookies with no record at all fall back to the flat jar.
 const covered=new Set(normalized.map(record=>record.name));
 const extras=Object.entries(jar||{}).filter(([name,value])=>typeof name==='string'&&name&&value!==undefined&&value!==null&&!covered.has(name)).map(([name,value])=>name+'='+value);
 return [scoped,...extras].filter(Boolean).join('; ');
}
module.exports={normalizeCookieRecord,parseSetCookie,selectCookies,cookieHeader,cookieHeaderWithFallback};
