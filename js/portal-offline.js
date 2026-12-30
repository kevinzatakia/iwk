/* Offline policies — keeps copies of documents on this device and shows them
   without internet. Used by js/portal.js through window.PortalOffline.
   Copies live in IndexedDB (not the service worker's cache, which is purged on
   every release). Each belongs to one login email and is removed at log out. */
(function () {
  'use strict';

  var VIEWER_CACHE = 'portal-viewer-3.11.174'; // same name in sw.js, which never purges it
  var PDFJS = '/js/pdfjs/pdf.min.js', PDFJS_WORKER = '/js/pdfjs/pdf.worker.min.js';

  // ---------- storage ----------
  var dbPromise = null;
  function db() {
    if (!window.indexedDB) { return Promise.reject(new Error('This browser cannot save files offline.')); }
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve, reject) {
        var rq = indexedDB.open('portalOffline', 1);
        rq.onupgradeneeded = function () {
          rq.result.createObjectStore('files', { keyPath: 'key' }); // the bytes
          rq.result.createObjectStore('meta', { keyPath: 'key' });  // name, dates, size
        };
        rq.onsuccess = function () { resolve(rq.result); };
        rq.onerror = function () { dbPromise = null; reject(rq.error); };
      });
    }
    return dbPromise;
  }
  // Runs fn(filesStore, metaStore) in one transaction; resolves with fn's request result.
  function tx(mode, fn) {
    return db().then(function (d) {
      return new Promise(function (resolve, reject) {
        var t = d.transaction(['files', 'meta'], mode);
        var rq = fn(t.objectStore('files'), t.objectStore('meta'));
        t.oncomplete = function () { resolve(rq && rq.result); };
        t.onabort = t.onerror = function () { reject(t.error || new Error('Could not use this device’s storage.')); };
      });
    });
  }
  function low(s) { return String(s || '').toLowerCase(); }
  function keyOf(owner, url) { return low(owner) + '|' + url; }

  function list(owner) {
    return tx('readonly', function (f, m) { return m.getAll(); }).then(function (all) {
      return (all || []).filter(function (x) { return x.owner === low(owner); });
    });
  }
  function save(owner, doc, mimeType, bytes) {
    var key = keyOf(owner, doc.fileURL);
    var meta = {
      key: key, owner: low(owner), fileURL: doc.fileURL, fileName: doc.fileName || 'Document',
      expiryDate: doc.expiryDate || '', own: !!doc.own, mimeType: mimeType || '', size: bytes.byteLength, savedAt: Date.now()
    };
    return tx('readwrite', function (f, m) { f.put({ key: key, bytes: bytes }); m.put(meta); }).then(function () { return meta; });
  }
  function remove(owner, url) {
    var key = keyOf(owner, url);
    return tx('readwrite', function (f, m) { f.delete(key); m.delete(key); });
  }
  // Removes every copy, or every copy that is not `keepOwner`'s.
  function wipe(keepOwner) {
    return tx('readonly', function (f, m) { return m.getAll(); }).then(function (all) {
      var gone = (all || []).filter(function (x) { return !keepOwner || x.owner !== low(keepOwner); });
      if (!gone.length) { return; }
      return tx('readwrite', function (f, m) { gone.forEach(function (x) { f.delete(x.key); m.delete(x.key); }); });
    });
  }

  // Downloads the PDF viewer for offline use (once, about 1.5 MB).
  function prepareViewer() {
    if (!window.caches) { return Promise.reject(new Error('This browser cannot save files offline.')); }
    return caches.open(VIEWER_CACHE).then(function (c) {
      return c.keys().then(function (k) { return k.length >= 2 ? null : c.addAll([PDFJS, PDFJS_WORKER]); });
    });
  }

  // ---------- viewer ----------
  var pdfLibPromise = null;
  function pdfLib() {
    if (!pdfLibPromise) {
      pdfLibPromise = new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = PDFJS;
        s.onload = function () { window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER; resolve(window.pdfjsLib); };
        s.onerror = function () { pdfLibPromise = null; s.remove(); reject(new Error('Could not open the viewer. Use Download instead.')); };
        document.head.appendChild(s);
      });
    }
    return pdfLibPromise;
  }

  function $(id) { return document.getElementById(id); }
  var open = null; // { meta, bytes, task, watcher } of the copy on screen

  function fileKind(meta) {
    if (/pdf/i.test(meta.mimeType) || /\.pdf$/i.test(meta.fileName)) { return 'pdf'; }
    return /^image\/(png|jpe?g|gif|webp)$/i.test(meta.mimeType) ? 'image' : 'other';
  }
  function note(msg) { var n = $('offlineNote'); n.textContent = msg || ''; n.hidden = !msg; }

  function view(owner, url) {
    return tx('readonly', function (f, m) {
      var out = {};
      f.get(keyOf(owner, url)).onsuccess = function (e) { out.file = e.target.result; };
      m.get(keyOf(owner, url)).onsuccess = function (e) { out.meta = e.target.result; };
      return { result: out };
    }).then(function (r) {
      if (!r.file || !r.meta) { throw new Error('This saved copy is no longer on this device.'); }
      closeViewer();
      var me = open = { meta: r.meta, bytes: r.file.bytes };
      $('offlineTitle').textContent = r.meta.fileName;
      $('offlineViewer').hidden = false;
      document.body.style.overflow = 'hidden';
      $('offlineClose').focus();
      var kind = fileKind(r.meta);
      if (kind === 'pdf') { return showPdf(me); }
      if (kind === 'image') { return showImage(me); }
      note('This type of file can’t be shown here. Tap Download to open it.');
    });
  }

  function showImage(me) {
    // A data: address, because the site's security policy does not allow blob: images.
    var r = new FileReader();
    r.onload = function () {
      if (open !== me) { return; }
      var img = document.createElement('img');
      img.alt = me.meta.fileName; img.src = r.result;
      $('offlinePages').appendChild(img);
    };
    r.readAsDataURL(new Blob([me.bytes], { type: me.meta.mimeType }));
  }

  function showPdf(me) {
    note('Opening…');
    return pdfLib().then(function (lib) {
      if (open !== me) { return; }
      // slice(): the worker takes over the buffer it is given. isEvalSupported stays
      // off: it closes a known hole in this pdf.js version (CVE-2024-4367).
      me.task = lib.getDocument({ data: new Uint8Array(me.bytes.slice(0)), isEvalSupported: false });
      me.task.onPassword = function (submit, reason) {
        if (open !== me) { return; }
        note(reason === 2 ? 'That password did not work. Please try again.' : 'This policy is protected. Enter its password.');
        $('offlinePass').hidden = false;
        $('offlinePassInput').value = ''; $('offlinePassInput').focus();
        me.submitPassword = submit;
      };
      return me.task.promise.then(function (pdf) {
        if (open !== me) { return; }
        note('');
        return pdf.getPage(1).then(function (first) { if (open === me) { layoutPages(me, pdf, first); } });
      });
    }).catch(function (e) {
      if (open === me) { note(/viewer/.test(e && e.message) ? e.message : 'Could not show this file here. Tap Download to open it.'); }
    });
  }

  // One placeholder per page; a page is drawn when it comes near the screen and
  // cleared when it is far away, so long policies don't run a phone out of memory.
  function layoutPages(me, pdf, first) {
    var wrap = $('offlinePages'), size = first.getViewport({ scale: 1 });
    me.watcher = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        var box = en.target;
        box._near = en.isIntersecting;
        if (en.isIntersecting) { drawPage(me, pdf, box); }
        else { box.innerHTML = ''; }
      });
    }, { root: $('offlineScroll'), rootMargin: '1200px 0px' });
    for (var i = 1; i <= pdf.numPages; i++) {
      var box = document.createElement('div');
      box.className = 'portal-offline-page';
      box.setAttribute('role', 'img');
      box.setAttribute('aria-label', 'Page ' + i + ' of ' + pdf.numPages);
      box.style.aspectRatio = size.width + ' / ' + size.height;
      box._num = i;
      wrap.appendChild(box);
      me.watcher.observe(box);
    }
  }
  function drawPage(me, pdf, box) {
    if (box._drawing || box.firstChild) { return; }
    box._drawing = true;
    pdf.getPage(box._num).then(function (page) {
      var base = page.getViewport({ scale: 1 });
      box.style.aspectRatio = base.width + ' / ' + base.height;
      // At least 2x, so small print stays readable when the client zooms in.
      var px = Math.min(2000, box.clientWidth * Math.max(2, window.devicePixelRatio || 1));
      var vp = page.getViewport({ scale: px / base.width });
      var c = document.createElement('canvas');
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      return page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise.then(function () {
        box._drawing = false;
        if (open === me && box._near) { box.innerHTML = ''; box.appendChild(c); }
      });
    }).catch(function () { box._drawing = false; });
  }

  function closeViewer() {
    if (open) {
      if (open.watcher) { open.watcher.disconnect(); }
      if (open.task) { open.task.destroy(); }
      open = null;
    }
    $('offlinePages').innerHTML = '';
    $('offlinePass').hidden = true;
    $('offlineViewer').hidden = true;
    note('');
    document.body.style.overflow = '';
  }

  // Puts a normal copy in the phone's own files. An iPhone home-screen app can't
  // download, so there it opens the share sheet (Save to Files, WhatsApp, Print).
  function download() {
    if (!open) { return; }
    var type = open.meta.mimeType || 'application/octet-stream';
    var name = open.meta.fileName;
    if (fileKind(open.meta) === 'pdf' && !/\.pdf$/i.test(name)) { name += '.pdf'; }
    if (isIOS()) {
      var file = new File([open.bytes], name, { type: type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file] }).catch(function () {}); // closed without choosing
        return;
      }
    }
    var a = document.createElement('a');
    var url = URL.createObjectURL(new Blob([open.bytes], { type: type }));
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }
  function isIOS() {
    return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  $('offlineClose').addEventListener('click', closeViewer);
  $('offlineDownload').addEventListener('click', download);
  $('offlinePass').addEventListener('submit', function (e) {
    e.preventDefault();
    var pass = $('offlinePassInput').value;
    if (!open || !open.submitPassword || !pass) { return; }
    $('offlinePass').hidden = true;
    note('Opening…');
    open.submitPassword(pass);
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && open) { closeViewer(); } });

  window.PortalOffline = {
    list: list, save: save, remove: remove, wipe: wipe, prepareViewer: prepareViewer,
    view: view, closeViewer: closeViewer,
    // iPhone Safari clears a site's storage after about a week without a visit,
    // unless the site was added to the home screen.
    needsHomeScreen: function () { return isIOS() && !navigator.standalone; }
  };
})();
