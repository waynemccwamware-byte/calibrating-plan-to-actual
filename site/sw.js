// Retired 30-Nov-2026 (v0.7.7): with this offline copy in place, Safari refused to read files chosen in the page.
// Any browser that still has the old worker installs this one, which clears the saved copy and removes itself.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.map(k => caches.delete(k))))
    .then(() => self.registration.unregister())
    .then(() => self.clients.matchAll({ type: 'window' }))
    .then(cs => cs.forEach(c => c.navigate(c.url))));
});
