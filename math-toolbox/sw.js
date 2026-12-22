// 數學教具箱：離線快取（先用快取，背景更新）
const CACHE='mathtoolbox-v1.4-20261222b';
const FILES=['app.html','manifest.webmanifest','icon-192.png','icon-512.png','icon-180.png'];
self.addEventListener('install',e=>{ e.waitUntil(caches.open(CACHE).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting())); });
self.addEventListener('activate',e=>{ e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE&&k.startsWith('mathtoolbox-')).map(k=>caches.delete(k)))).then(()=>self.clients.claim())); });
self.addEventListener('fetch',e=>{ const u=new URL(e.request.url); if(e.request.method!=='GET'||u.origin!==location.origin) return;
  e.respondWith(caches.open(CACHE).then(async c=>{ const key=u.pathname.endsWith('/app.html')?'app.html':e.request; const hit=await c.match(key,{ignoreSearch:true});
    const net=fetch(e.request).then(r=>{ if(r.ok&&FILES.some(f=>u.pathname.endsWith('/'+f))) c.put(key,r.clone()); return r; }).catch(()=>hit);
    return hit||net; })); });
