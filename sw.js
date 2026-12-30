'use strict';
// Keeps the small public shell, so the page opens without a network. src/lock.js keeps the encrypted files.
const PREFIX = 'offline-page' + new URL('./', location.href).pathname + 'shell-';
const CACHE = PREFIX + '6f43d51a190f';   // set by tools/publish.py
const SHELL = ['./', 'lock.js', 'manifest.webmanifest', 'icon.png'];

self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await cache.addAll(SHELL.map(path => new Request(path, { cache: 'reload' })));
  await self.skipWaiting();
})()));

self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
  await self.clients.claim();
})()));

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(request.mode === 'navigate' ? './' : request, { ignoreSearch: true });
    return hit || fetch(request);
  })());
});
