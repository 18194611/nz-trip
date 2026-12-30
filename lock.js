'use strict';
// Published page: asks for the password, downloads the encrypted files once, then starts the app from them.
// pack.json is public and holds no content: salt, PBKDF2 rounds, and the names and sizes of the encrypted files.
// Every encrypted file is: 12-byte nonce + AES-256-GCM ciphertext. tools/publish.py writes them.
(() => {
  const $ = id => document.getElementById(id);
  const STORE = 'offline-page' + new URL('./', location.href).pathname;   // github.io shares storage between sites
  const cacheReady = caches.open(STORE + 'data');
  const text = new TextEncoder();
  const say = (message, bad = false) => { $('status').textContent = message; $('status').classList.toggle('bad', bad); };
  const fromBase64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  class WrongPassword extends Error {}

  // The QR code from tools/publish.py carries the password after "#k=". Browsers do not send that part to the server.
  const linkPassword = (() => {
    const found = /^#k=(.+)$/.exec(location.hash);
    try { return found && decodeURIComponent(found[1]).trim(); } catch { return null; }
  })();
  addEventListener('hashchange', () => { if (location.hash.startsWith('#k=')) location.reload(); });
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const inIOSBrowser = isIOS && navigator.standalone !== true;
  // An iPhone keeps the storage of Safari and of the home screen icon apart, so the icon needs the password too.
  // With a manifest the icon opens start_url; without one it opens this address, password included.
  if (!(isIOS && linkPassword)) {
    document.head.append(Object.assign(document.createElement('link'), { rel: 'manifest', href: 'manifest.webmanifest' }));
  }

  // ---------- storage ----------

  function db(mode, action) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(STORE, 1);
      open.onupgradeneeded = () => open.result.createObjectStore('keys');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction('keys', mode), request = action(tx.objectStore('keys'));
        tx.oncomplete = () => { open.result.close(); resolve(request.result); };
        tx.onerror = tx.onabort = () => { open.result.close(); reject(tx.error); };
      };
    });
  }
  // The browser keeps a key object that scripts can use but not read. The password itself is never stored.
  const savedKey = () => db('readonly', s => s.get('key')).catch(() => null);
  const saveKey = (salt, key) => db('readwrite', s => s.put({ salt, key }, 'key')).catch(() => {});

  async function request(name, options, ms) {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), ms);
    try {
      const res = await fetch(name, { ...options, signal: stop.signal });
      if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
      return await res.arrayBuffer();
    } finally { clearTimeout(timer); }
  }

  const parsePack = buffer => JSON.parse(new TextDecoder().decode(buffer));
  const onlinePack = async () => parsePack(await request('pack.json', { cache: 'no-store' }, 15000));
  async function storedPack() {
    const hit = await (await cacheReady).match('pack.json');
    return hit ? hit.json() : null;
  }
  const storePack = async pack => (await cacheReady).put('pack.json', new Response(JSON.stringify(pack)));
  const filesOf = pack => [pack.app, ...pack.map];
  async function isComplete(pack) {
    const cache = await cacheReady;
    return (await Promise.all(filesOf(pack).map(f => cache.match(f.name)))).every(Boolean);
  }

  // From the phone when it is there, otherwise from the network and then kept.
  async function load(file) {
    const cache = await cacheReady, hit = await cache.match(file.name);
    if (hit) return hit.arrayBuffer();
    for (let attempt = 1; ; attempt++) {
      try {
        const data = await request(file.name, {}, 90000);
        if (data.byteLength !== file.size) throw new Error(`${file.name}: incomplete`);
        await cache.put(file.name, new Response(data));
        return data;
      } catch (err) { if (attempt === 3 || !navigator.onLine) throw err; }
    }
  }

  async function prune(pack) {
    const cache = await cacheReady, keep = new Set(['pack.json', ...filesOf(pack).map(f => f.name)]);
    for (const req of await cache.keys()) if (!keep.has(req.url.split('/').pop())) await cache.delete(req);
  }

  // ---------- encryption ----------

  async function deriveKey(password, pack) {
    const base = await crypto.subtle.importKey('raw', text.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: fromBase64(pack.salt), iterations: pack.rounds }, base, 512);
    return crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['decrypt']);   // the rest names the files
  }

  async function decrypt(key, data, label) {
    try {
      return new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: new Uint8Array(data, 0, 12), additionalData: text.encode(label) }, key, new Uint8Array(data, 12)));
    } catch { throw new WrongPassword('密码不对'); }
  }

  // ---------- open ----------

  async function loadMap(pack, key) {
    const out = new Uint8Array(pack.mapSize), queue = [...pack.map.entries()];
    let done = 0;
    $('bar').hidden = false;
    const worker = async () => {
      for (let next; (next = queue.shift());) {
        const [i, file] = next;
        out.set(await decrypt(key, await load(file), `map:${i}`), i * pack.chunk);
        $('bar').value = ++done / pack.map.length;
        say(`正在准备离线地图 ${Math.round(done / pack.map.length * 100)}%，请别关掉页面`);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return out;
  }

  async function open(pack, key) {
    const app = JSON.parse(new TextDecoder().decode(await decrypt(key, await load(pack.app), 'app')));
    await saveKey(pack.salt, key);
    if (!await storedPack()) await storePack(pack);
    const isNew = !await isComplete(pack);
    const files = new Map(Object.entries(app.files));
    let mapSaved = true;
    try { files.set('data/basemap.pmtiles', await loadMap(pack, key)); }
    catch (err) { mapSaved = false; console.warn('Map not complete yet', err); }   // the itinerary still opens
    if (mapSaved) { await storePack(pack); await prune(pack); }

    window.UNLOCKED_FILES = files;
    $('lock-style').remove();
    for (const css of app.css) document.head.append(Object.assign(document.createElement('style'), { textContent: css }));
    document.body.innerHTML = app.body;
    for (const js of app.js) document.body.append(Object.assign(document.createElement('script'), { textContent: js }));

    if (!mapSaved) toast('离线地图没下载完，请连上 Wi-Fi 后重新打开');
    else if (isNew) {
      navigator.storage?.persist?.().catch(() => {});
      const ready = 'serviceWorker' in navigator && await Promise.race([
        navigator.serviceWorker.ready.then(() => true), new Promise(r => setTimeout(r, 20000, false))]);
      toast(ready ? '已存好，没网也能打开' : '这个浏览器不能离线保存');
    }
  }

  function toast(message) {
    const el = Object.assign(document.createElement('div'), { className: 'notice', textContent: message });
    el.setAttribute('role', 'status');
    document.body.append(el);
    setTimeout(() => el.remove(), 8000);
  }

  // A newer version is downloaded behind the running one and used from the next start.
  async function update(current) {
    const latest = await onlinePack();
    if (JSON.stringify(latest) === JSON.stringify(current)) return;
    for (const file of filesOf(latest)) await load(file);
    await storePack(latest);
    await prune(latest);
    toast('内容有更新，关掉再打开就能看到');
  }

  async function askPassword(pack) {
    $('ios').hidden = !inIOSBrowser;
    if (inIOSBrowser && linkPassword) {
      $('ios').textContent = '密码已经填好。先点 Safari 的“共享”（在地址栏的菜单里），选“添加到主屏幕”，再从主屏幕的图标打开。这个网址带着密码，不要转发。';
      $('password').value = linkPassword;
      $('go').textContent = '只在这里看一下';
    }
    $('form').hidden = false;
    say('');
    await new Promise(resolve => {
      $('form').onsubmit = async event => {
        event.preventDefault();
        $('go').disabled = true;
        $('password').blur();   // closes the keyboard, so the app starts with the full height
        say('正在解锁…');
        try {
          await open(pack, await deriveKey($('password').value.trim(), pack));
          resolve();
        } catch (err) {
          $('go').disabled = false;
          say(err instanceof WrongPassword ? '密码不对，请再试一次' : '没下载成功，请检查网络后再试', true);
        }
      };
    });
  }

  async function start() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(err => console.warn(err));
    const stored = await storedPack(), complete = stored && await isComplete(stored);
    let pack = stored;
    if (!complete) {
      try { pack = await onlinePack(); } catch (err) { if (!stored) throw err; }
    }
    const saved = await savedKey();
    let opened = false;
    const attempt = async key => {
      try { await open(pack, key); opened = true; }
      catch (err) { if (!(err instanceof WrongPassword)) throw err; }
    };
    const showSteps = inIOSBrowser && linkPassword;   // opening here would not fill the home screen icon
    if (!showSteps && saved && saved.salt === pack.salt) await attempt(saved.key);
    if (!showSteps && !opened && linkPassword) await attempt(await deriveKey(linkPassword, pack));
    if (!opened) await askPassword(pack);
    if (complete) update(pack).catch(() => {});   // offline: try again next time
  }

  start().catch(err => { console.error(err); say('打不开。第一次使用需要联网，请连上网后重新打开。', true); });
})();
