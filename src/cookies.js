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
  return {name,value:c.value,domain,hostOnly:c.hostOnly===undefined?!String(c.domain||'').startsWith('.'):Boolean(c.hostOnly),path:typeof c.path==='string'&&c.path.startsWith('/')?c.path:(u?defaultPath(u.pathname):'/'),secure:Boolean(c.secure),httpOnly:Boolean(c.httpOnly),expires:c.expires!==null&&c.expires!==undefined&&Number.isFinite(Number(c.expires))?Number(c.expires):(c.expirationDate?Number(c.expirationDate)*1000:null),sameSite:c.sameSite||null};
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
 return (Array.isArray(records)?records:[]).map(c=>normalizeCookieRecord(c)).filter(c=>c&&(c.hostOnly?host===c.domain:(host===c.domain||host.endsWith('.'+c.domain)))&&(path===c.path||(path.startsWith(c.path)&&(c.path.endsWith('/')||path[c.path.length]==='/')))&&(!c.secure||u.protocol==='https:')&&(c.expires===null||c.expires>now)).sort((a,b)=>b.path.length-a.path.length);
}
function cookieHeader(records,targetUrl){return selectCookies(records,targetUrl).map(c=>c.name+'='+c.value).join('; ');}
module.exports={normalizeCookieRecord,parseSetCookie,selectCookies,cookieHeader};
