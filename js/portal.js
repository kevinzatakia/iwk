/* Client Portal — routing, auth, and Google Apps Script calls.
   SPA: shows/hides <section class="pv"> views without reloading. */
(function () {
  'use strict';

  // ============================================================
  // CONFIG — set these two after deploying the Apps Script backend.
  // ============================================================
  // Paste the /exec URL of the deployed portal Apps Script (see
  // apps-script-portal-endpoint.gs) here:
  var PORTAL_ENDPOINT = 'https://script.google.com/macros/s/AKfycbzmtXzedSrhzr5Jq7rFTzdNFuzFl593oWpDVrnTcLWmDjoZgEcFzW1lHOWlStufYgUs/exec';
  // The one email address that unlocks the admin dashboard:
  var ADMIN_EMAIL = 'admin@insureitwithkevin.in';
  // "Sign in with Google" client ID (…apps.googleusercontent.com). Not a secret, and
  // must match GOOGLE_CLIENT_ID in the Apps Script. Empty = the button stays hidden.
  var GOOGLE_CLIENT_ID = '268493730491-0c5dtgcn815s33t9tebfppokmh423bn5.apps.googleusercontent.com';

  var offline = window.PortalOffline; // js/portal-offline.js

  var MAX_FILE = 5 * 1024 * 1024; // 5 MB
  var EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

  // ---- tiny helpers ----
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function isAdmin(email) { return (email || '').toLowerCase() === ADMIN_EMAIL.toLowerCase(); }

  var statusEl = $('portalStatus');
  function status(kind, msg) {
    statusEl.hidden = false;
    statusEl.className = 'portal-status ' + kind;
    statusEl.textContent = msg;
    if (kind === 'ok' || kind === 'info') { setTimeout(function () { statusEl.hidden = true; }, kind === 'info' ? 6000 : 4000); }
  }
  function clearStatus() { statusEl.hidden = true; }
  function fieldErr(node, msg) { node.hidden = false; node.textContent = msg; }

  // ---- session ----
  function getEmail() { return localStorage.getItem('portalEmail'); }
  function getName() { return localStorage.getItem('portalName') || 'there'; }
  // Proof of login from the backend, sent with every request (see gasGet/gasUpload).
  function getToken() { return localStorage.getItem('portalToken') || ''; }
  function setSession(email, name, token) {
    localStorage.setItem('portalEmail', email);
    if (token) { localStorage.setItem('portalToken', token); } else { localStorage.removeItem('portalToken'); }
    if (name) { localStorage.setItem('portalName', name); }
  }
  function clearSession() { localStorage.removeItem('portalEmail'); localStorage.removeItem('portalName'); localStorage.removeItem('portalToken'); }

  // ---- GAS requests ----
  // Apps Script Web Apps send NO CORS header and 302-redirect every request, so a
  // browser fetch() can't read the reply ("Failed to fetch"). We work around that
  // two ways:
  //   • reads  → fetch without cookies (see fetchOnce), with JSONP as the fallback.
  //     JSONP: load the endpoint as a <script> that calls us back. Script
  //     tags aren't subject to CORS, so we actually get the JSON. (Requires the
  //     Apps Script domains in the page's script-src CSP.)
  //   • writes → no-cors POST: uploads carry a big base64 body that won't fit in a
  //     GET URL, so we POST them fire-and-forget (the reply is opaque/unreadable)
  //     and re-read the document list afterwards to confirm.
  // Reads go over JSONP (Apps Script sends no CORS header, so fetch() can't read the
  // reply). Apps Script goes COLD when idle and rate-limits under load, so three
  // measures stop one slow/failed call from wedging the whole app:
  //   • CONCURRENCY CAP + queue — never hold more than MAX_INFLIGHT JSONP <script>
  //     connections at once, so the browser's ~6-per-host limit can't be saturated
  //     by reads (extra calls wait in JS, not as stuck sockets). This is the core fix.
  //   • FAST-FAIL on a non-JSONP reply — if the <script> fires `load` but our callback
  //     never ran, Apps Script served an HTML error/throttle page (invalid JS → a
  //     swallowed syntax error, and NO `onerror`); we fail at once and free the slot
  //     instead of hanging the full timeout — that hang was what wedged the pool.
  //   • one backoff RETRY, but ONLY for idempotent reads (retrying a write could
  //     duplicate it).
  var jsonpSeq = 0;
  var MAX_INFLIGHT = 3;        // headroom under the browser's ~6 connections/host
  var JSONP_TIMEOUT = 12000;   // per attempt. The backend is now fast (memoised Sheet
                               // open + a short server cache), so 12s still covers an
                               // Apps Script cold start while failing a stuck call ~2×
                               // sooner. A cache-first paint makes any retry invisible.
  var FILE_TIMEOUT = 90000;    // getFileData carries a whole document (up to ~7 MB)
  function timeoutFor(params) { return params.action === 'getFileData' ? FILE_TIMEOUT : JSONP_TIMEOUT; }
  var JSONP_RETRIES = 2;       // reads only (isRetryableRead); backoff 800ms → 1600ms
  var jsonpInFlight = 0;
  var jsonpQueue = [];

  function notConfigured() {
    return PORTAL_ENDPOINT.indexOf('PASTE_YOUR') === 0;
  }

  // Only 'get*' reads and the bootstrap load are safe to auto-retry; everything else
  // (register/login/create*/update*/delete*/submitClaim/mark*) has side effects.
  function isRetryableRead(params) {
    var a = (params && params.action) || '';
    return a === 'bootstrap' || a.indexOf('get') === 0;
  }

  // A single JSONP attempt.
  function jsonpOnce(params) {
    return new Promise(function (resolve, reject) {
      var cb = 'gasjsonp_' + (++jsonpSeq) + '_' + Date.now();
      var script = document.createElement('script');
      var settled = false, called = false;
      var timer = setTimeout(function () { finish(new Error('The request timed out. Please try again.')); }, timeoutFor(params));

      function cleanup() {
        clearTimeout(timer);
        try { delete window[cb]; } catch (_) { window[cb] = undefined; }
        if (script.parentNode) { script.parentNode.removeChild(script); }
      }
      function finish(err, data) {
        if (settled) { return; }
        settled = true;
        cleanup();
        if (err) { reject(err); } else { resolve(data); }
      }

      window[cb] = function (data) { called = true; finish(null, data); };
      script.onerror = function () { finish(new Error('Could not reach the server. Please try again.')); };
      // Loaded, but the callback ran synchronously during that load — so if it didn't,
      // the reply wasn't JSONP (an Apps Script error/throttle page). Fail now and free
      // the connection slot rather than waiting out the timeout.
      script.onload = function () { if (!called) { finish(new Error('The server is busy. Please try again.')); } };

      var qs = 'callback=' + encodeURIComponent(cb);
      Object.keys(params).forEach(function (k) {
        qs += '&' + encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
      });
      script.src = PORTAL_ENDPOINT + '?' + qs;
      document.head.appendChild(script);
    });
  }

  // A single attempt over fetch(), sent WITHOUT Google sign-in cookies.
  // JSONP <script> tags send those cookies, and when a browser is signed in to
  // several Google accounts, Google redirects the call to /macros/u/N/… and answers
  // "not found" ("Could not reach the server"). Signed-out calls don't hit that, and
  // for them Apps Script does allow the page to read the reply.
  function fetchOnce(params) {
    var ctl = window.AbortController ? new AbortController() : null;
    var timer;
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        reject(new Error('The request timed out. Please try again.'));
        if (ctl) { ctl.abort(); }
      }, timeoutFor(params));
    });
    var qs = Object.keys(params).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
    }).join('&');
    var call = fetch(PORTAL_ENDPOINT + '?' + qs, { credentials: 'omit', signal: ctl ? ctl.signal : undefined })
      .then(function (r) { return r.text(); }, function () {
        var e = new Error('Could not reach the server. Please try again.');
        e.unreachable = true;
        throw e;
      })
      .then(function (t) {
        try { return JSON.parse(t); } catch (_) { throw new Error('The server is busy. Please try again.'); }
      });
    return Promise.race([call, timeout]).then(
      function (d) { clearTimeout(timer); return d; },
      function (e) { clearTimeout(timer); throw e; });
  }

  // fetch first; if it can't connect at all, fall back to JSONP. Only for calls that
  // are safe to send twice (reads and login). Once JSONP has proved to be the one that
  // works in this browser, every later call uses it.
  var preferJsonp = !window.fetch;
  function requestOnce(params) {
    if (preferJsonp) { return jsonpOnce(params); }
    return fetchOnce(params).catch(function (e) {
      if (!e.unreachable || !(isRetryableRead(params) || params.action === 'login' || params.action === 'googleLogin')) { throw e; }
      return jsonpOnce(params).then(function (d) { preferJsonp = true; return d; });
    });
  }

  // One attempt + up to `triesLeft` backoff retries, reusing the same slot.
  function jsonpWithRetry(params, triesLeft, delay) {
    return requestOnce(params).catch(function (e) {
      if (triesLeft <= 0) { throw e; }
      return new Promise(function (r) { setTimeout(r, delay); })
        .then(function () { return jsonpWithRetry(params, triesLeft - 1, delay * 2); });
    });
  }

  // Starts queued reads while a connection slot is free, then pumps the next.
  function pumpJsonpQueue() {
    while (jsonpInFlight < MAX_INFLIGHT && jsonpQueue.length) {
      var job = jsonpQueue.shift();
      jsonpInFlight++;
      jsonpWithRetry(job.params, job.retryable ? JSONP_RETRIES : 0, 800)
        .then(job.resolve, job.reject)
        .then(function () { jsonpInFlight--; pumpJsonpQueue(); });
    }
  }

  // JSONP GET — concurrency-capped + (reads only) retried. `params` → query string.
  function gasGet(params) {
    if (notConfigured()) {
      return Promise.reject(new Error('The portal backend URL is not configured yet (PORTAL_ENDPOINT in js/portal.js).'));
    }
    var token = getToken();
    return new Promise(function (resolve, reject) {
      jsonpQueue.push({ params: withToken(params, token), retryable: isRetryableRead(params), resolve: resolve, reject: reject });
      pumpJsonpQueue();
    }).then(function (data) {
      if (data && data.code === 'AUTH') {
        // Let the caller finish first, then send them to the login page.
        if (getEmail() && getToken() === token) { setTimeout(function () { sessionExpired(token); }, 0); }
        throw new Error('Please log in again.');
      }
      return data;
    });
  }

  function withToken(params, token) {
    if (!token) { return params; }
    var out = { token: token };
    Object.keys(params).forEach(function (k) { out[k] = params[k]; });
    return out;
  }

  // The backend no longer accepts this login (expired, PIN changed, or signed in
  // before login tokens existed): forget it and ask for the PIN again.
  function sessionExpired(token) {
    if (!getEmail() || getToken() !== token) { return; } // already handled
    var email = getEmail();
    stopNotifPolling();
    clearSession(); // saved copies stay, but open only after this email logs in again
    offline.closeViewer();
    document.querySelectorAll('.pmodal').forEach(function (m) { m.hidden = true; });
    $('logEmail').value = email;
    $('logPin').value = '';
    showView('login-view');
    status('err', 'For your security, please log in again.');
  }

  // no-cors POST for uploads. Resolves once Apps Script has processed the request;
  // the response is opaque, so success is confirmed by re-reading the doc list.
  function gasUpload(payload) {
    if (notConfigured()) {
      return Promise.reject(new Error('The portal backend URL is not configured yet (PORTAL_ENDPOINT in js/portal.js).'));
    }
    return fetch(PORTAL_ENDPOINT, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(withToken(payload, getToken()))
    });
  }

  function readB64(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { var s = r.result || ''; resolve(s.indexOf(',') >= 0 ? s.split(',')[1] : s); };
      r.onerror = function () { reject(new Error('Could not read the file.')); };
      r.readAsDataURL(file);
    });
  }

  // ============================================================
  // ROUTING
  // ============================================================
  var VIEWS = ['home-view', 'register-view', 'login-view', 'forgot-view', 'client-dashboard-view', 'admin-dashboard-view', 'life-view'];

  function setNav(view) {
    var onClient = view === 'client-dashboard-view';
    var onAdmin = view === 'admin-dashboard-view';
    $('navAbout').hidden = !onClient;
    $('navProfile').hidden = !onClient;
    $('notifBell').hidden = !(onClient || onAdmin); // admin gets notifications too
    if (!(onClient || onAdmin)) { $('notifCenter').hidden = true; }
    $('navLogout').hidden = !(onClient || onAdmin);
    // The slide-in menu (hamburger) is admin-only now; clients log out from the
    // Profile tab and navigate via the bottom nav.
    $('menuToggle').hidden = !onAdmin;
  }

  function showView(id) {
    clearStatus();
    VIEWS.forEach(function (v) { var n = $(v); if (n) { n.hidden = (v !== id); } });
    setNav(id);
    if (id !== 'login-view') { endGoogleLink(); }
    if (id === 'login-view' || id === 'register-view') { loadGoogle(); drawGoogle(); }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // Route based on the stored session.
  function route() {
    var email = getEmail();
    if (!email) { showView('home-view'); return; }
    if (isAdmin(email)) { showView('admin-dashboard-view'); loadAdmin(); }
    else { showView('client-dashboard-view'); loadClient(); }
  }

  // ============================================================
  // REGISTER
  // ============================================================
  $('registerForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = $('registerErr'); err.hidden = true;
    var first = $('regFirst').value.trim();
    var last = $('regLast').value.trim();
    var email = $('regEmail').value.trim();
    var phone = $('regPhone').value.trim();
    var dob = $('regDob').value;
    var pin = $('regPin').value;
    var pin2 = $('regPin2').value;

    if (first.length < 1) { return fieldErr(err, 'Please enter your first name.'); }
    if (!EMAIL_RE.test(email)) { return fieldErr(err, 'Please enter a valid email address.'); }
    if (!/^[0-9]{10}$/.test(phone)) { return fieldErr(err, 'Please enter your 10-digit phone number.'); }
    if (!/^[0-9]{4}$/.test(pin)) { return fieldErr(err, 'Your PIN must be exactly 4 digits.'); }
    if (pin !== pin2) { return fieldErr(err, 'The two PINs do not match.'); }

    var btn = $('registerBtn'); btn.disabled = true; btn.textContent = 'Creating…';
    gasGet({ action: 'register', firstName: first, lastName: last, email: email, phone: phone, dob: dob, pin: pin })
      .then(function (data) {
        if (data && data.status === 'success') {
          setSession(email, first, data.token);
          offline.wipe(email).catch(function () {});
          status('ok', 'Account created — welcome!');
          route();
        } else if (data && data.status === 'verify') {
          // This email already has records with Kevin: prove it with an emailed code.
          resetEmail = email;
          showForgotStep(true);
          $('resetSent').textContent = 'Your account is almost ready. We sent a 6-digit code to ' + email +
            ' to confirm it is yours. Enter it here and choose your PIN. The code works for 10 minutes; check spam too.';
          showView('forgot-view');
        } else {
          fieldErr(err, (data && data.message) || 'Could not register. Please try again.');
        }
      })
      .catch(function (e2) { fieldErr(err, e2.message || 'Network error. Please try again.'); })
      .then(function () { btn.disabled = false; btn.textContent = 'Create account'; });
  });

  // ============================================================
  // LOGIN
  // ============================================================
  function finishLogin(email, data) {
    endGoogleLink();
    setSession(email, data.firstName || '', data.token);
    offline.wipe(email).catch(function () {}); // another person's saved copies don't stay
    route();
  }

  $('loginForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = $('loginErr'); err.hidden = true;
    var email = $('logEmail').value.trim();
    var pin = $('logPin').value;
    if (!EMAIL_RE.test(email)) { return fieldErr(err, 'Please enter a valid email address.'); }
    if (!/^[0-9]{4}$/.test(pin)) { return fieldErr(err, 'Your PIN must be exactly 4 digits.'); }

    var btn = $('loginBtn'); btn.disabled = true; btn.textContent = 'Logging in…';
    var ask = googleCredential
      ? { action: 'googleLogin', credential: googleCredential, pin: pin }
      : { action: 'login', email: email, pin: pin };
    gasGet(ask)
      .then(function (data) {
        if (data && data.status === 'success') {
          finishLogin(email, data);
        } else {
          fieldErr(err, (data && data.message) || 'Incorrect email or PIN.');
        }
      })
      .catch(function (e2) { fieldErr(err, e2.message || 'Network error. Please try again.'); })
      .then(function () { btn.disabled = false; btn.textContent = 'Log in'; });
  });

  // ============================================================
  // SIGN IN WITH GOOGLE — Google's script draws the button and hands us an ID token;
  // the Apps Script checks it and logs in the account with that email.
  // ============================================================
  var googleState = 'off'; // off | loading | ready
  var googleBusy = false;
  var googleCredential = ''; // held only while we ask for the PIN of a first-time link

  function loadGoogle() {
    if (!GOOGLE_CLIENT_ID || googleState !== 'off') { return; }
    googleState = 'loading';
    var s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = function () {
      if (!(window.google && google.accounts && google.accounts.id)) { googleState = 'off'; return; }
      google.accounts.id.initialize({ client_id: GOOGLE_CLIENT_ID, callback: onGoogle, ux_mode: 'popup' });
      googleState = 'ready';
      drawGoogle();
    };
    // Blocked or offline: the button just never appears; PIN login is unaffected.
    s.onerror = function () { googleState = 'off'; s.remove(); };
    document.head.appendChild(s);
  }

  // The button needs a real width, so it is drawn once its view is visible.
  function drawGoogle() {
    if (googleState !== 'ready') { return; }
    [['login-view', 'googleLogin', 'signin_with'], ['register-view', 'googleRegister', 'signup_with']].forEach(function (g) {
      var box = $(g[1]), slot = box.querySelector('.portal-google-btn');
      if ($(g[0]).hidden || slot.childElementCount) { return; }
      box.hidden = false;
      google.accounts.id.renderButton(slot, {
        type: 'standard', theme: 'outline', size: 'large', text: g[2], logo_alignment: 'center',
        width: Math.max(200, Math.min(400, Math.floor(slot.clientWidth)))
      });
    });
  }

  function endGoogleLink() {
    googleCredential = '';
    $('googleLinkNote').hidden = true;
    $('logEmail').readOnly = false;
  }

  function onGoogle(resp) {
    if (googleBusy || !resp || !resp.credential) { return; }
    googleBusy = true;
    var onRegister = !$('register-view').hidden;
    var err = $(onRegister ? 'registerErr' : 'loginErr'); err.hidden = true;
    endGoogleLink();
    status('info', 'Signing you in with Google…');
    gasGet({ action: 'googleLogin', credential: resp.credential })
      .then(function (data) {
        clearStatus();
        if (data && data.status === 'success') { finishLogin(data.email, data); return; }
        if (data && data.code === 'no_account') {
          // Carry over what Google told us; phone, date of birth and PIN are still theirs to fill.
          $('regEmail').value = data.email || '';
          $('regFirst').value = data.firstName || '';
          $('regLast').value = data.lastName || '';
          showView('register-view');
          $('registerErr').hidden = true;
          status('ok', 'No account yet for ' + data.email + '. Add your phone number and choose a PIN to create one.');
          return;
        }
        if (data && data.code === 'pin_needed') {
          showView('login-view');
          googleCredential = resp.credential;
          $('logEmail').value = data.email;
          $('logEmail').readOnly = true;
          $('logPin').value = '';
          $('loginErr').hidden = true;
          $('googleLinkNote').textContent = data.message;
          $('googleLinkNote').hidden = false;
          $('logPin').focus();
          return;
        }
        fieldErr(err, (data && data.message) || 'Google sign-in did not work. Please log in with your PIN.');
      })
      .catch(function (e2) { clearStatus(); fieldErr(err, e2.message || 'Network error. Please try again.'); })
      .then(function () { googleBusy = false; });
  }

  // ============================================================
  // FORGOT PIN — step 1 emails a 6-digit code, step 2 swaps it for a new PIN.
  // ============================================================
  var resetEmail = '';

  function showForgotStep(sent) {
    $('forgotForm').hidden = sent;
    $('resetForm').hidden = !sent;
    $('forgotErr').hidden = true;
    $('resetErr').hidden = true;
    $('resetForm').reset();
  }

  $('forgotOpen').addEventListener('click', function () {
    showForgotStep(false);
    $('fgEmail').value = $('logEmail').value.trim();
    showView('forgot-view');
  });
  $('forgotAgain').addEventListener('click', function () { showForgotStep(false); });

  $('forgotForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = $('forgotErr'); err.hidden = true;
    var email = $('fgEmail').value.trim();
    if (!EMAIL_RE.test(email)) { return fieldErr(err, 'Please enter a valid email address.'); }

    function codeStep() {
      resetEmail = email;
      showForgotStep(true);
      $('resetSent').textContent = 'If ' + email + ' is registered, a 6-digit code is on its way. It works for 10 minutes. ' +
        'Check your spam folder too, and wait a minute before asking for another.';
    }
    var btn = $('forgotBtn'); btn.disabled = true; btn.textContent = 'Sending…';
    gasGet({ action: 'requestPinReset', email: email })
      .then(function (data) {
        if (data && data.status === 'success') { codeStep(); }
        else { fieldErr(err, (data && data.message) || 'Could not send the code. Please try again.'); }
      })
      .catch(function (e2) {
        // A slow reply usually still means the email went out, so let them enter the code.
        if (/timed out/.test(e2.message || '')) { codeStep(); return; }
        fieldErr(err, e2.message || 'Network error. Please try again.');
      })
      .then(function () { btn.disabled = false; btn.textContent = 'Send code'; });
  });

  $('resetForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = $('resetErr'); err.hidden = true;
    var code = $('fgCode').value.trim();
    var pin = $('fgPin').value;
    if (!/^[0-9]{6}$/.test(code)) { return fieldErr(err, 'Please enter the 6-digit code from the email.'); }
    if (!/^[0-9]{4}$/.test(pin)) { return fieldErr(err, 'Your new PIN must be exactly 4 digits.'); }
    if (pin !== $('fgPin2').value) { return fieldErr(err, 'The two PINs do not match.'); }

    var btn = $('resetBtn'); btn.disabled = true; btn.textContent = 'Saving…';
    gasGet({ action: 'resetPin', email: resetEmail, code: code, pin: pin })
      .then(function (data) {
        if (data && data.status === 'success') {
          showForgotStep(false);
          $('logEmail').value = resetEmail;
          $('logPin').value = '';
          $('loginErr').hidden = true;
          showView('login-view');
          status('ok', 'Your PIN has been changed. Log in with the new one.');
        } else {
          fieldErr(err, (data && data.message) || 'Could not change the PIN. Please try again.');
        }
      })
      .catch(function (e2) { fieldErr(err, e2.message || 'Network error. Please try again.'); })
      .then(function () { btn.disabled = false; btn.textContent = 'Save new PIN'; });
  });

  // ============================================================
  // CLIENT DASHBOARD
  // ============================================================
  // Three-dot menu at the end of a document row. Delete sits inside it, away from
  // the document link, so it can't be tapped by mistake. onDelete receives the
  // three-dot button, which callers disable while the request is running.
  var openDocMenu = null; // { wrap, close } of the one open menu
  function closeDocMenu() { if (openDocMenu) { openDocMenu.close(); } }
  function docMenu(fileName, onDelete) {
    var wrap = el('div', 'portal-doc-menu');
    var btn = el('button', 'portal-doc-menubtn', '⋮'); btn.type = 'button';
    btn.setAttribute('aria-label', 'More options for ' + (fileName || 'document'));
    btn.setAttribute('aria-expanded', 'false');
    var pop = el('div', 'portal-doc-menupop'); pop.hidden = true;
    var del = el('button', 'portal-doc-del', 'Delete'); del.type = 'button';
    del.setAttribute('aria-label', 'Delete ' + (fileName || 'document'));
    pop.appendChild(del);
    wrap.appendChild(btn); wrap.appendChild(pop);

    function close() { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); openDocMenu = null; }
    btn.addEventListener('click', function () {
      var wasOpen = !pop.hidden;
      closeDocMenu();
      if (wasOpen) { return; }
      pop.hidden = false; btn.setAttribute('aria-expanded', 'true');
      openDocMenu = { wrap: wrap, close: close };
    });
    del.addEventListener('click', function () { close(); onDelete(btn); });
    return wrap;
  }
  document.addEventListener('click', function (e) {
    if (openDocMenu && !openDocMenu.wrap.contains(e.target)) { closeDocMenu(); }
  });

  // readOnly hides the Delete control — used when a member views another family
  // member's or the POC's documents (they may view, not delete).
  function docRow(doc, readOnly) {
    var li = el('li');
    var main = el('div', 'portal-doc-main');
    var a = el('a', null, doc.fileName || 'Document');
    a.href = doc.fileURL || '#'; a.target = '_blank'; a.rel = 'noopener';
    main.appendChild(a);
    var metaBits = [];
    if (doc.timestamp) { metaBits.push(new Date(doc.timestamp).toLocaleDateString()); }
    if (doc.expiryDate) { metaBits.push((isDocExpired(doc) ? 'Expired ' : 'Expires ') + fmtDate(doc.expiryDate)); }
    if (doc.sumInsured) { metaBits.push('SI ' + inr(doc.sumInsured)); }
    if (metaBits.length) { main.appendChild(el('span', 'portal-doc-meta', metaBits.join(' · '))); }
    if (doc.linkedViaFamily) { main.appendChild(el('span', 'portal-doc-tag', 'Linked via Family Account')); }
    li.appendChild(main);
    if (doc.fileURL) { li.appendChild(offlineBtn(doc, a)); }

    if (readOnly) { return li; }
    li.appendChild(docMenu(doc.fileName, function (btn) { deleteDoc(doc, btn); }));
    return li;
  }

  function deleteDoc(doc, btn) {
    if (!doc || !doc.fileURL) { return; }
    portalConfirm('Delete "' + (doc.fileName || 'this document') + '"? It will be removed from your portal.', { yes: 'Delete' }).then(function (ok) {
      if (!ok) { return; }
      btn.disabled = true;
      status('info', 'Deleting…');
      gasGet({ action: 'deleteDocument', email: getEmail(), fileURL: doc.fileURL })
        .then(function (data) {
          if (data && data.status === 'success') { status('ok', 'Deleted.'); removeSaved(doc.fileURL); loadDocuments(); }
          else { status('err', (data && data.message) || 'Could not delete.'); btn.disabled = false; }
        })
        .catch(function (e2) { status('err', e2.message || 'Could not delete.'); btn.disabled = false; });
    });
  }

  // ============================================================
  // OFFLINE POLICIES — copies kept on this device (js/portal-offline.js). Each
  // document row gets a "Save offline" button; saved ones are listed at the top of
  // the Documents tab and open without internet.
  // ============================================================
  var savedDocs = {};   // fileURL → details of the copy on this device
  var savingDocs = {};  // fileURL → true while its copy is being fetched

  function offlineBtn(doc, link) {
    var b = el('button', 'portal-doc-offline');
    b.type = 'button';
    b._doc = doc;
    paintOfflineBtn(b);
    b.addEventListener('click', function () {
      if (savedDocs[doc.fileURL]) { openSaved(doc.fileURL); } else { saveOffline(doc); }
    });
    // Without internet the normal link can't open, so use the saved copy.
    link.addEventListener('click', function (e) {
      if (!navigator.onLine && savedDocs[doc.fileURL]) { e.preventDefault(); openSaved(doc.fileURL); }
    });
    return b;
  }
  function paintOfflineBtn(b) {
    var url = b._doc.fileURL, saved = !!savedDocs[url];
    b.disabled = !!savingDocs[url];
    b.textContent = savingDocs[url] ? 'Saving…' : (saved ? '✓ Saved' : 'Save offline');
    b.classList.toggle('is-saved', saved);
    b.setAttribute('aria-label', (saved ? 'Open saved copy of ' : 'Save offline: ') + (b._doc.fileName || 'document'));
  }
  function paintOffline() {
    document.querySelectorAll('.portal-doc-offline').forEach(paintOfflineBtn);
    var urls = Object.keys(savedDocs), ul = $('savedList');
    urls.sort(function (a, b) { return savedDocs[b].savedAt - savedDocs[a].savedAt; });
    $('savedFolder').hidden = !urls.length;
    $('savedHint').hidden = !offline.needsHomeScreen();
    ul.innerHTML = '';
    urls.forEach(function (url) {
      var m = savedDocs[url], li = el('li'), main = el('div', 'portal-doc-main');
      var name = el('button', 'linkbtn portal-saved-name', m.fileName); name.type = 'button';
      name.addEventListener('click', function () { openSaved(url); });
      main.appendChild(name);
      var bits = [];
      if (m.expiryDate) { bits.push((isDocExpired(m) ? 'Expired ' : 'Expires ') + fmtDate(m.expiryDate)); }
      bits.push(formatBytes(m.size));
      main.appendChild(el('span', 'portal-doc-meta', bits.join(' · ')));
      li.appendChild(main);
      var rm = el('button', 'linkbtn portal-saved-remove', 'Remove copy'); rm.type = 'button';
      rm.setAttribute('aria-label', 'Remove the saved copy of ' + m.fileName + ' from this device');
      rm.addEventListener('click', function () {
        portalConfirm('This removes the copy on this device only. The policy stays in your portal.', { title: 'Remove saved copy?' })
          .then(function (ok) { if (ok) { removeSaved(url); } });
      });
      li.appendChild(rm);
      ul.appendChild(li);
    });
    paintConnection();
  }
  function paintConnection() {
    var off = !navigator.onLine;
    $('offlineBar').hidden = !off;
    if (off) {
      $('offlineBarText').textContent = Object.keys(savedDocs).length
        ? 'No internet right now. Your saved policies still open.'
        : 'No internet right now. Policies you save offline will open here next time.';
      $('offlineBarBtn').hidden = !Object.keys(savedDocs).length;
    }
  }
  function loadSaved() {
    var me = getEmail();
    savedDocs = {};
    return offline.list(me).catch(function () { return []; }).then(function (all) {
      if (getEmail() !== me) { return; }
      all.forEach(function (m) { savedDocs[m.fileURL] = m; });
      paintOffline();
    });
  }
  function openSaved(url) {
    offline.view(getEmail(), url).catch(function (e) {
      status('err', (e && e.message) || 'Could not open the saved copy.');
      loadSaved();
    });
  }
  function removeSaved(url) {
    if (!savedDocs[url]) { return Promise.resolve(); }
    return offline.remove(getEmail(), url).then(function () { delete savedDocs[url]; paintOffline(); })
      .catch(function () { status('err', 'Could not remove the saved copy.'); });
  }
  function saveOffline(doc) {
    var me = getEmail(), url = doc.fileURL;
    if (savingDocs[url]) { return; }
    if (!navigator.onLine) { status('err', 'You need internet to save a policy. Please try again when you are connected.'); return; }
    savingDocs[url] = true;
    paintOffline();
    offline.prepareViewer()
      .then(function () { return gasGet({ action: 'getFileData', email: me, fileURL: url }); })
      .then(function (r) {
        if (!r || r.status !== 'success' || !r.data) { throw new Error((r && r.message) || 'Could not save this policy.'); }
        if (getEmail() !== me) { return; } // logged out meanwhile: keep nothing
        var own = clientDocsCache.some(function (d) { return d.fileURL === url; });
        return offline.save(me, { fileURL: url, fileName: doc.fileName || r.fileName, expiryDate: doc.expiryDate, own: own },
          r.mimeType, b64Bytes(r.data)).then(function (m) {
          if (getEmail() !== me) { return offline.remove(me, url); }
          savedDocs[url] = m;
          if (navigator.storage && navigator.storage.persist) { navigator.storage.persist().catch(function () {}); }
          status('ok', 'Saved. You can open it without internet.');
        });
      })
      .catch(function (e) {
        if (!getEmail()) { return; }
        var full = e && e.name === 'QuotaExceededError';
        status('err', full ? 'This device is out of space. Free some space and try again.' : (e && e.message) || 'Could not save this policy.');
      })
      .then(function () { delete savingDocs[url]; paintOffline(); });
  }
  function b64Bytes(b64) {
    var bin = atob(b64), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) { out[i] = bin.charCodeAt(i); }
    return out.buffer;
  }
  // A document taken off this account (deleted, or shared by mistake) loses its saved
  // copy too. Only for the account's own list: family documents aren't in it.
  function pruneSaved(documents) {
    if (!documents || documents.status !== 'success') { return; }
    Object.keys(savedDocs).forEach(function (url) {
      if (savedDocs[url].own && !documents.documents.some(function (d) { return d.fileURL === url; })) { removeSaved(url); }
    });
  }
  window.addEventListener('online', paintConnection);
  window.addEventListener('offline', paintConnection);
  $('offlineBarBtn').addEventListener('click', function () { switchTab('tab-documents'); });

  // Logging out also removes the saved copies and the remembered portal data.
  function logout() {
    var n = Object.keys(savedDocs).length;
    var ask = n ? portalConfirm('Your ' + (n === 1 ? 'saved policy' : n + ' saved policies') + ' will be removed from this device. You can save again after logging in.',
      { title: 'Log out?', yes: 'Log out' }) : Promise.resolve(true);
    ask.then(function (ok) {
      if (!ok) { return; }
      stopNotifPolling();
      try { localStorage.removeItem(bootCacheKey()); } catch (e) {}
      clearSession();
      savedDocs = {};
      paintOffline();
      showView('home-view');
      offline.wipe().catch(function () { status('err', 'Could not remove the saved policies from this device.'); });
    });
  }

  // "Your Policies" (admin-sent documents) split into Active / Expired by each
  // file's own expiry date. Active = expiry today-or-later (or no expiry set);
  // Expired = expiry has already passed.
  var adminPoliciesCache = [];
  var policyFilter = 'active'; // 'active' | 'expired'

  function isDocExpired(doc) {
    var d = toDate(doc && doc.expiryDate);
    if (!d) { return false; } // no expiry on file → treat as active
    return d.setHours(0, 0, 0, 0) < new Date().setHours(0, 0, 0, 0);
  }

  function renderPoliciesDocs() {
    var ul = $('policiesList');
    if (!ul) { return; }
    var expired = policyFilter === 'expired';
    var list = adminPoliciesCache.filter(function (d) { return isDocExpired(d) === expired; });
    renderList(ul, list, expired
      ? 'No expired policies — you\'re all up to date.'
      : 'No active policies shared yet.');
  }

  function loadClient() {
    $('clientName').textContent = getName();
    switchTab('tab-home');
    closeAllPanels();
    setDocsLoading();
    var saved = loadSaved();
    loadBootstrap(saved);
    startNotifPolling();
    maybeShowPushOptin();
  }

  function setDocsLoading() {
    var pol = $('policiesList'), up = $('uploadsList');
    pol.innerHTML = ''; pol.appendChild(el('li', 'portal-empty', 'Loading…'));
    up.innerHTML = ''; up.appendChild(el('li', 'portal-empty', 'Loading…'));
  }

  // Bootstrap payload from the last successful load, kept in localStorage keyed by
  // email so the portal can paint INSTANTLY on open (stale-while-revalidate) instead
  // of showing a blank screen until Apps Script responds. All access is guarded — a
  // private window or full storage just falls back to the network-only path.
  var bootLife = null; // life policies from the latest bootstrap, to seed the Life view
  function bootCacheKey() { return 'portalBoot:' + String(getEmail() || '').toLowerCase(); }
  function readBootCache() {
    try { var s = localStorage.getItem(bootCacheKey()); return s ? JSON.parse(s) : null; } catch (e) { return null; }
  }
  function writeBootCache(b) {
    try { localStorage.setItem(bootCacheKey(), JSON.stringify(b)); } catch (e) {}
  }
  function applyBootstrap(b) {
    applyProfile(b.profile);
    applyFamily(b.family);
    renderFamilyProfiles((b.subProfiles && b.subProfiles.profiles) || []);
    applyNotifications(b.notifications);
    applyDocuments(b.documents);
    applyLifePolicies(b.lifePolicies);
  }

  // ONE cold-load round-trip replacing the old 5–6 separate JSONP reads (the dominant
  // load latency), now with stale-while-revalidate: paint from the local cache first
  // (no blank screen / timeout on a normal open), then refresh in the background.
  function loadBootstrap(saved) {
    var cached = readBootCache();
    var shownCache = false;
    if (cached && cached.status === 'success') {
      applyBootstrap(cached);
      shownCache = true;
      status('info', 'Updating…');
    }
    gasGet({ action: 'bootstrap', email: getEmail() })
      .then(function (b) {
        if (b && b.status === 'success') {
          applyBootstrap(b);
          writeBootCache(b);
          saved.then(function () { pruneSaved(b.documents); });
          clearStatus();
          return;
        }
        // Old backend without the bootstrap action → use the individual reads once.
        // (Only this case falls back; a timeout must NOT, or it piles 5 more slow
        // calls onto Apps Script's serialized per-user queue.)
        if (b && /unknown action/i.test(b.message || '')) { loadClientLegacy(); return; }
        if (shownCache) { status('info', 'Showing your saved data — couldn’t reach the server just now.'); }
        else { status('err', (b && b.message) || 'Could not load your portal. Please pull to refresh.'); }
      })
      .catch(function (e) {
        if (shownCache) { status('info', 'Showing your saved data — couldn’t reach the server just now.'); }
        else { status('err', (e && e.message) || 'Loading is taking longer than usual. Please refresh.'); }
      });
  }

  function loadClientLegacy() {
    loadProfile();
    loadFamily();
    loadFamilyProfiles();
    loadNotifications();
    loadDocuments();
  }

  function loadDocuments() {
    setDocsLoading();
    gasGet({ action: 'getDocuments', email: getEmail() })
      .then(applyDocuments)
      .catch(function (e2) {
        var pol = $('policiesList'), up = $('uploadsList');
        pol.innerHTML = ''; pol.appendChild(el('li', 'portal-empty', 'Could not load.'));
        up.innerHTML = ''; up.appendChild(el('li', 'portal-empty', 'Could not load.'));
        status('err', (e2 && e2.message) || 'Could not load your documents.');
      });
  }

  function applyDocuments(data) {
    var docs = (data && data.documents) || [];
    clientDocsCache = docs; // for per-sub-profile document reveal
    var policies = docs.filter(function (d) { return (d.uploadedBy || '').toLowerCase() === 'admin'; });
    var uploads = docs.filter(function (d) { return (d.uploadedBy || '').toLowerCase() !== 'admin'; });
    adminPoliciesCache = policies;
    renderPoliciesDocs();
    renderTimeline(); // renewals are derived from document expiry dates
    renderList($('uploadsList'), uploads, 'You haven\'t uploaded anything yet.');
  }

  function renderList(ul, docs, emptyMsg) {
    ul.innerHTML = '';
    if (!docs.length) { ul.appendChild(el('li', 'portal-empty', emptyMsg)); return; }
    docs.forEach(function (d) { ul.appendChild(docRow(d)); });
  }

  // ============================================================
  // STAGED UPLOADER + VERIFICATION
  //   Files are held locally (never uploaded on selection) so the user can review
  //   and remove them; "Continue" opens a custom Yes/No modal, and only "Yes"
  //   pushes them to the server. Reused for "My Uploads" and claim documents.
  // ============================================================
  function formatBytes(bytes) {
    if (bytes < 1024) { return bytes + ' B'; }
    var kb = bytes / 1024;
    if (kb < 1024) { return (kb < 10 ? kb.toFixed(1) : Math.round(kb)) + ' KB'; }
    var mb = kb / 1024;
    return (mb < 10 ? mb.toFixed(1) : Math.round(mb)) + ' MB';
  }

  // Uploads a list of files sequentially via the existing clientUpload action.
  // nameFn lets the caller prefix the stored filename (e.g. per claim).
  // notify: true → email Kevin a summary after the upload (used for "My Uploads",
  // not for claim-document uploads, which the claim intimation already flags).
  function uploadFiles(files, nameFn, notify) {
    var chain = Promise.resolve(), ok = 0, uploaded = [];
    files.forEach(function (f) {
      chain = chain.then(function () {
        return readB64(f).then(function (b64) {
          return gasUpload({ action: 'clientUpload', email: getEmail(), fileName: nameFn(f), mimeType: f.type || 'application/octet-stream', fileData: b64, expiryDate: f._expiry || '', notify: notify ? 1 : '' })
            .then(function () { ok++; uploaded.push(f.name + (f._expiry ? ' (expires ' + f._expiry + ')' : '')); });
        });
      });
    });
    // Only the documents changed — refresh just those (one light getDocuments call)
    // instead of re-running the whole heavy bootstrap, which right after a Drive
    // write can queue behind it (Apps Script serializes a user's calls) and time out.
    return chain.then(function () {
      loadDocuments();
      if (notify && ok) { notifyAdminUpload(uploaded); }
      return ok;
    });
  }

  // Best-effort email to Kevin when a client uploads document(s) — reuses the
  // enquiry Apps Script (same path claims/quotes use), so no portal backend change.
  function notifyAdminUpload(names) {
    var who = ((profile.firstName || '') + ' ' + (profile.lastName || '')).trim() || getName();
    var products = 'PORTAL UPLOAD — ' + who + ' (' + (profile.email || getEmail()) + ') uploaded '
      + names.length + ' document' + (names.length > 1 ? 's' : '') + ': ' + names.join('; ');
    postEnquiry({ name: who, email: profile.email || getEmail(), mobile: profile.phone || '', products: products });
  }

  // Shared verify modal: openVerifyUpload(count, onYes) → Yes runs onYes.
  var verifyPending = null;
  function openVerifyUpload(count, onYes) {
    verifyPending = onYes;
    $('verifyUploadCount').textContent = count === 1
      ? 'This 1 file will be sent to Kevin.'
      : ('These ' + count + ' files will be sent to Kevin.');
    $('modalVerifyUpload').hidden = false;
  }
  $('verifyUploadYes').addEventListener('click', function () {
    $('modalVerifyUpload').hidden = true;
    var cb = verifyPending; verifyPending = null; if (cb) { cb(); }
  });
  $('verifyUploadNo').addEventListener('click', function () {
    $('modalVerifyUpload').hidden = true; verifyPending = null;
  });

  var uploaderSeq = 0;
  // opts: { title, accept, multiple, note, commitLabel, expiry, onCommit(files) -> Promise<count> }
  //   expiry: true → each staged file shows an optional policy-expiry date input; the
  //   chosen date rides on the File as f._expiry for onCommit/uploadFiles to send.
  function buildUploader(opts) {
    var staged = [];
    var seq = ++uploaderSeq;
    var box = el('div', 'portal-uploader'); box.hidden = true;

    var head = el('div', 'portal-uploader-head');
    head.appendChild(el('span', 'portal-uploader-title', opts.title || 'Upload documents'));
    var closeBtn = el('button', 'portal-uploader-close', '×'); closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close uploader');
    head.appendChild(closeBtn); box.appendChild(head);

    var input = document.createElement('input');
    input.type = 'file'; input.className = 'portal-file-input'; input.id = 'uploaderInput_' + seq;
    if (opts.multiple) { input.multiple = true; }
    if (opts.accept) { input.accept = opts.accept; }

    var drop = el('div', 'portal-dropzone');
    var dzInner = el('div', 'portal-dropzone-inner');
    dzInner.appendChild(el('span', 'portal-dropzone-ico', '⬆'));
    var browse = el('label', 'portal-dropzone-browse', 'Browse'); browse.setAttribute('for', input.id);
    dzInner.appendChild(browse);
    dzInner.appendChild(el('span', 'portal-dropzone-hint', opts.note || 'or drop files here'));
    drop.appendChild(dzInner);
    box.appendChild(input); box.appendChild(drop);

    var list = el('ul', 'portal-staged-list'); box.appendChild(list);
    var statusN = el('div', 'portal-uploader-status'); statusN.hidden = true; box.appendChild(statusN);
    var cont = el('button', 'btn btn-primary portal-uploader-continue', opts.commitLabel || 'Continue');
    cont.type = 'button'; cont.disabled = true; box.appendChild(cont);

    function setStatus(kind, msg) {
      if (!kind) { statusN.hidden = true; statusN.innerHTML = ''; return; }
      statusN.className = 'portal-uploader-status ' + kind; statusN.innerHTML = '';
      if (kind === 'busy') { statusN.appendChild(el('span', 'portal-spinner')); }
      else if (kind === 'ok') { statusN.appendChild(el('span', 'portal-check', '✓')); }
      statusN.appendChild(document.createTextNode(msg)); statusN.hidden = false;
    }

    function render() {
      list.innerHTML = '';
      staged.forEach(function (f, i) {
        var li = el('li', 'portal-staged-item');
        var meta = el('div', 'portal-staged-meta');
        meta.appendChild(el('span', 'portal-staged-name', f.name));
        meta.appendChild(el('span', 'portal-staged-size', formatBytes(f.size)));
        li.appendChild(meta);
        if (opts.expiry) {
          var exp = document.createElement('input');
          exp.type = 'date'; exp.className = 'f portal-staged-expiry';
          exp.value = f._expiry || '';
          exp.title = 'Policy expiry date (optional)';
          exp.setAttribute('aria-label', 'Policy expiry date for ' + f.name);
          exp.addEventListener('change', function () { f._expiry = this.value; });
          li.appendChild(exp);
        }
        var rm = el('button', 'portal-staged-remove', '×'); rm.type = 'button';
        rm.setAttribute('aria-label', 'Remove ' + f.name);
        rm.addEventListener('click', function () { staged.splice(i, 1); render(); });
        li.appendChild(rm);
        list.appendChild(li);
      });
      cont.disabled = staged.length === 0;
    }

    function addFiles(fileList) {
      setStatus(null);
      var rejected = 0;
      Array.prototype.slice.call(fileList || []).forEach(function (f) {
        if (f.size > MAX_FILE) { rejected++; return; }
        if (!staged.some(function (s) { return s.name === f.name && s.size === f.size; })) { staged.push(f); }
      });
      if (!opts.multiple && staged.length > 1) { staged = staged.slice(-1); }
      if (rejected) { setStatus('err', rejected + ' file' + (rejected > 1 ? 's' : '') + ' over 5 MB skipped.'); }
      render();
    }

    input.addEventListener('change', function () { addFiles(this.files); this.value = ''; });
    ['dragenter', 'dragover'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('is-drag'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('is-drag'); }); });
    drop.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files) { addFiles(e.dataTransfer.files); } });

    closeBtn.addEventListener('click', function () { box.hidden = true; staged = []; render(); setStatus(null); });

    cont.addEventListener('click', function () {
      if (!staged.length) { return; }
      openVerifyUpload(staged.length, function () {
        cont.disabled = true; closeBtn.disabled = true;
        setStatus('busy', 'Uploading ' + staged.length + ' file' + (staged.length > 1 ? 's' : '') + '…');
        opts.onCommit(staged.slice()).then(function (n) {
          staged = []; render();
          setStatus('ok', n + ' document' + (n > 1 ? 's' : '') + ' sent to Kevin');
        }).catch(function (e2) {
          setStatus('err', (e2 && e2.message) || 'Upload failed. Please try again.');
        }).then(function () { closeBtn.disabled = false; cont.disabled = staged.length === 0; });
      });
    });

    render();
    return {
      box: box,
      open: function () { box.hidden = false; setStatus(null); },
      // Clear any staged files/status and keep the box visible (for modal-hosted use).
      reset: function () { staged = []; render(); setStatus(null); box.hidden = false; }
    };
  }

  // ("My Uploads" upload button removed — clients now upload via the "Add Policy"
  // overlay. The uploads list itself still shows what they've sent.)

  // "Your Policies" Active / Expired atomic filter.
  document.querySelectorAll('#policyFilter .portal-filter-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      policyFilter = b.getAttribute('data-filter') === 'expired' ? 'expired' : 'active';
      document.querySelectorAll('#policyFilter .portal-filter-btn').forEach(function (o) {
        var on = o === b;
        o.classList.toggle('is-active', on);
        o.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      renderPoliciesDocs();
    });
  });

  // "Add a policy" — opens the same staged-upload flow as "My Uploads", but in a
  // dark overlay modal (#modalAddPolicy). Files upload to Kevin like any client doc.
  var addPolicyUploader = buildUploader({
    title: 'Upload a document',
    accept: '.pdf,.jpg,.jpeg,.png,image/*,.heic,.heif',
    multiple: true,
    note: 'PDF, JPG or PNG · up to 5 MB each · set the policy expiry (optional)',
    expiry: true, // let the client set each policy's expiry date
    onCommit: function (files) {
      // Uploads are Drive-bound (Google's file-create + share take several seconds
      // each and Apps Script can't speed that up). So don't trap the user on a
      // ~20s spinner — close the overlay now and finish in the background with a
      // status toast for the result.
      $('modalAddPolicy').hidden = true;
      status('ok', 'Uploading your document' + (files.length > 1 ? 's' : '') + '… you can keep using the portal.');
      uploadFiles(files, function (f) { return f.name; }, true)
        .then(function (n) { status('ok', n + ' document' + (n > 1 ? 's' : '') + ' uploaded — sent to Kevin.'); })
        .catch(function () { status('err', 'Upload failed — please try again.'); });
      return Promise.resolve(files.length); // don't keep the (now-hidden) uploader busy
    }
  });
  $('addPolicyMount').appendChild(addPolicyUploader.box);
  addPolicyUploader.box.hidden = false; // always shown inside its modal
  function openAddPolicy() { addPolicyUploader.reset(); $('modalAddPolicy').hidden = false; }

  // ============================================================
  // FAMILY ORGANIZER (POC mode)
  //   A user with dependent profiles (managed by Kevin in the Sheet) can turn on
  //   "Family Mode" to see everyone's policies, renewals and claims in one hub.
  //   The mode preference + banner dismissal live in localStorage (no backend
  //   write needed); the data itself is read-only via getFamily.
  // ============================================================
  var family = { isFamilyPoc: false, profiles: [], policies: [], claims: [] };
  var familyFilter = 'all'; // 'all' or a profileId

  // Family view is now the default for every client (the hub lives on the Home tab).
  function familyModeOn() { return true; }

  // ---- formatting ----
  function inr(n) { return '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN'); }
  function toDate(v) { if (!v) { return null; } var d = new Date(v); return isNaN(d.getTime()) ? null : d; }
  function fmtDate(v) {
    var d = toDate(v); if (!d) { return String(v || '—'); }
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  }
  function daysUntil(v) {
    var d = toDate(v); if (!d) { return null; }
    var today = new Date(); today.setHours(0, 0, 0, 0); d.setHours(0, 0, 0, 0);
    return Math.round((d - today) / 86400000);
  }
  function profileName(id) {
    var p = family.profiles.find(function (x) { return x.profileId === id; });
    if (p) { return p.name || p.relationship || 'Member'; }
    return getName(); // blank/unmatched profileId → the POC themselves
  }
  function isClaimDone(status) { return /complete|approv|settl|paid|closed|done/i.test(status || ''); }

  // Populate the family state + hub from a getFamily payload. Shared by the
  // standalone loadFamily() and the bootstrap fan-out.
  function applyFamily(data) {
    family = { isFamilyPoc: false, role: 'POC', pocEmail: getEmail(), pocName: '', pocDob: '', myProfileId: '', accountSumInsured: 0, profiles: [], policies: [], claims: [] };
    if (data && data.status === 'success') {
      family = {
        isFamilyPoc: !!data.isFamilyPoc,
        role: data.role === 'MEMBER' ? 'MEMBER' : 'POC',
        pocEmail: data.pocEmail || getEmail(),
        pocName: data.pocName || '',
        pocDob: data.pocDob || '',
        myProfileId: data.myProfileId || '',
        accountSumInsured: Number(data.accountSumInsured) || 0,
        profiles: data.profiles || [],
        policies: data.policies || [],
        claims: data.claims || []
      };
    }
    applyRoleGuardrails();
    renderFamilyChrome();
    if (familyModeOn()) { renderFamilyHub(); }
  }

  function loadFamily() {
    gasGet({ action: 'getFamily', email: getEmail() })
      .then(function (data) {
        applyFamily(data);
        // Standalone reload path: a dependent MEMBER's read-only roster is refreshed
        // under the POC's email (the bootstrap path supplies it inline instead).
        if (family.role === 'MEMBER') { loadFamilyProfiles(); }
      })
      .catch(function () { renderFamilyChrome(); }); // silent: family mode is a bonus, not core
  }

  // POC vs MEMBER guardrails (PRD): a dependent member's view is read-only — they
  // cannot add family members or edit account/contact details. Applied whenever the
  // family role is (re)resolved.
  function isMember() { return family.role === 'MEMBER'; }
  function applyRoleGuardrails() {
    var member = isMember();
    var addBtn = $('addFamilyProfileBtn'); if (addBtn) { addBtn.hidden = member; }
    var editBtn = $('profileEditBtn'); if (editBtn) { editBtn.hidden = member; }
  }

  // Show/hide the banner, toggle and hub based on the saved preference. Family
  // Mode is available to every client now — they build their own family list via
  // "Add family member", so we no longer gate on having existing profiles.
  // No-op: family view is always on, and the hub + document folders now live on
  // their own tabs (no toggle/banner to manage).
  function renderFamilyChrome() { }

  function filteredClaims() {
    return familyFilter === 'all' ? family.claims
      : family.claims.filter(function (c) { return c.profileId === familyFilter; });
  }

  function renderFamilyHub() {
    // Total Family Aggregate Sum Insured = the POC's manually-set SI + every
    // dependent Profile's SI. accountSumInsured is the POC's figure resolved
    // server-side, so the family total reads identically for the POC and for every
    // dependent member (bi-directional visibility).
    var acctSI = Number(family.accountSumInsured) || 0;
    var profSI = family.profiles.reduce(function (s, p) { return s + (Number(p.sumInsured) || 0); }, 0);
    var totalCover = acctSI + profSI;
    $('familyTotalCover').textContent = totalCover ? inr(totalCover) : '—';

    // Breakdown sub-line: a POC sees their own account cover; a dependent member
    // sees their individual cover (their profile's SI).
    var myCover = acctSI;
    if (isMember()) {
      var meP = family.profiles.filter(function (p) { return String(p.profileId) === String(family.myProfileId); })[0];
      myCover = meP ? (Number(meP.sumInsured) || 0) : 0;
    }
    $('familyCoverSub').textContent = 'Your cover ' + (myCover ? inr(myCover) : '—') +
      ' · ' + family.profiles.length + ' member' + (family.profiles.length === 1 ? '' : 's');

    // Active claims: the backend already scopes claims to the viewer (POC → the
    // whole family; member → only their own), so this count is correct per role.
    var openClaims = family.claims.filter(function (c) { return !isClaimDone(c.status); }).length;
    $('familyActiveClaims').textContent = String(openClaims);
    var claimsSub = $('familyClaimsSub');
    if (claimsSub) { claimsSub.textContent = isMember() ? 'your claims' : 'across the family'; }

    renderTimeline();
    renderClaims();
  }

  // Upcoming renewals are derived from policy DOCUMENT expiry dates — the POC's own
  // and any family-linked documents — not the hand-filled ledger. Any doc that
  // carries an expiry date counts (POC or family); soonest expiry first.
  function renderTimeline() {
    var ul = $('familyTimeline');
    if (!ul) { return; }
    ul.innerHTML = '';
    var upcoming = (clientDocsCache || [])
      .filter(function (d) { return toDate(d.expiryDate); })
      .sort(function (a, b) { return toDate(a.expiryDate) - toDate(b.expiryDate); });
    if (!upcoming.length) { ul.appendChild(el('li', 'portal-empty', 'No upcoming renewals.')); return; }
    upcoming.forEach(function (d) {
      var li = el('li', 'portal-timeline-item');
      var left = el('div', 'portal-tl-main');
      left.appendChild(el('span', 'portal-tl-title', d.fileName || 'Policy'));
      var who = d.linkedViaFamily ? 'Family member' : profileName(d.profileId);
      left.appendChild(el('span', 'portal-tl-meta', who + ' · ' + fmtDate(d.expiryDate)));
      li.appendChild(left);
      var days = daysUntil(d.expiryDate);
      var pillText = days == null ? '' : (days < 0 ? 'Overdue' : (days === 0 ? 'Due today' : 'in ' + days + 'd'));
      var pill = el('span', 'portal-tl-pill' + (days != null && days <= 14 ? ' is-soon' : ''), pillText);
      li.appendChild(pill);
      ul.appendChild(li);
    });
  }

  function renderClaims() {
    var ul = $('familyClaims');
    ul.innerHTML = '';
    var claims = filteredClaims();
    if (!claims.length) { ul.appendChild(el('li', 'portal-empty', 'No claims on record.')); return; }
    claims.forEach(function (c) {
      var li = el('li', 'portal-claim-item');
      var main = el('div', 'portal-claim-main');
      main.appendChild(el('span', 'portal-claim-title', profileName(c.profileId) + ' · ' + (c.policyType || 'Policy')));
      if (c.actionRequired) { main.appendChild(el('span', 'portal-claim-action', c.actionRequired)); }
      // Self-service intimations carry the richer detail the POC feed shows.
      if (c.intimated) {
        var bits = [];
        if (c.patientName) { bits.push('Patient: ' + c.patientName); }
        if (c.submittedByName) { bits.push('By ' + c.submittedByName); }
        if (c.policyNo) { bits.push('Policy ' + c.policyNo); }
        if (c.hospitalName) { bits.push(c.hospitalName + (c.admission ? ' · ' + fmtDate(c.admission) : '')); }
        if (bits.length) { main.appendChild(el('span', 'portal-claim-meta', bits.join(' · '))); }
      }
      if (c.lastUpdated) { main.appendChild(el('span', 'portal-claim-meta', (c.intimated ? 'Submitted ' : 'Updated ') + fmtDate(c.lastUpdated))); }
      li.appendChild(main);
      var done = isClaimDone(c.status);
      li.appendChild(el('span', 'portal-claim-status' + (done ? ' is-done' : ''), c.status || 'In progress'));
      // Documents-pending claims get an inline multi-file upload (iOS HEIC ok).
      if (isPendingDocs(c.status)) { li.classList.add('has-upload'); li.appendChild(buildClaimUpload(c)); }
      ul.appendChild(li);
    });
  }

  // (Family Mode is always on now — the old opt-in banner/toggle were removed.)

  // ============================================================
  // PROFILE + DASHBOARD PANELS (Claims / Expired Policies)
  // ============================================================
  var profile = { firstName: '', lastName: '', email: '', phone: '', sumInsured: 0, dob: '' };

  // Populate the profile card from a getProfile payload. Shared by loadProfile()
  // and the bootstrap fan-out.
  function applyProfile(data) {
    if (data && data.status === 'success') {
      profile = { firstName: data.firstName || '', lastName: data.lastName || '', email: data.email || getEmail(), phone: String(data.phone || '').trim(), sumInsured: Number(data.sumInsured) || 0, dob: data.dob || '' };
      fillProfileModal();
      $('phoneWarning').hidden = !!profile.phone; // nag only when we KNOW there's no phone
      maybeNudgePhone();
    } else {
      profile = { firstName: getName(), lastName: '', email: getEmail(), phone: '', sumInsured: 0, dob: '' };
      fillProfileModal();
      $('phoneWarning').hidden = true;
    }
    // The POC's own account Sum Insured feeds the Total Family Cover aggregate;
    // re-render the hub now that we have it (order with loadFamily isn't fixed).
    if (familyModeOn()) { renderFamilyHub(); }
  }

  function loadProfile() {
    gasGet({ action: 'getProfile', email: getEmail() })
      .then(applyProfile)
      .catch(function () {
        profile = { firstName: getName(), lastName: '', email: getEmail(), phone: '', sumInsured: 0, dob: '' };
        fillProfileModal();
        $('phoneWarning').hidden = true;
      });
  }

  function fillProfileModal() {
    var nm = ((profile.firstName || '') + ' ' + (profile.lastName || '')).trim() || getName();
    var em = profile.email || getEmail();
    $('profileName').textContent = nm;
    $('profileEmail').textContent = em;
    $('profilePhone').value = profile.phone || '';
    if ($('profileDob')) { $('profileDob').value = profile.dob || ''; }
    // Mirror onto the Profile tab card.
    if ($('profileTabName')) { $('profileTabName').textContent = nm; }
    if ($('profileTabEmail')) { $('profileTabEmail').textContent = em; }
    if ($('profileTabPhone')) { $('profileTabPhone').textContent = profile.phone || '—'; }
  }

  function openProfile() {
    fillProfileModal();
    $('profileErr').hidden = true;
    $('profileNote').hidden = !!profile.phone; // educational copy shown when no phone yet
    $('modalProfile').hidden = false;
  }

  // Progressive nudge: if the account has no phone, auto-open the Profile overlay
  // once per session (dismissible via its × — never blocks using the app).
  function maybeNudgePhone() {
    if (profile.phone || sessionStorage.getItem('phoneNudged') === '1') { return; }
    sessionStorage.setItem('phoneNudged', '1');
    openProfile();
  }

  $('navProfile').addEventListener('click', function () { closeDrawer(); switchTab('tab-profile'); });
  $('phoneWarning').addEventListener('click', openProfile);
  $('profileEditBtn').addEventListener('click', openProfile);

  // ============================================================
  // BOTTOM NAV — client SPA tab switching (Home/Documents/Add/Claims/Profile)
  // ============================================================
  // Note: 'tab-addpolicy' is intentionally excluded — the center nav button opens
  // the upload overlay (openAddPolicy) instead of switching to a tab.
  var CLIENT_TABS = ['tab-home', 'tab-documents', 'tab-claims', 'tab-profile'];
  function switchTab(id) {
    if (CLIENT_TABS.indexOf(id) < 0) { id = 'tab-home'; }
    CLIENT_TABS.forEach(function (t) { var n = $(t); if (n) { n.hidden = (t !== id); } });
    document.querySelectorAll('.portal-bn').forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-tab') === id);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  document.querySelectorAll('.portal-bn').forEach(function (b) {
    b.addEventListener('click', function () {
      var tab = b.getAttribute('data-tab');
      if (tab === 'tab-addpolicy') { openAddPolicy(); return; }
      switchTab(tab);
    });
  });

  // ---- Claim Intimation overlay ----
  $('claimIntimateBtn').addEventListener('click', function () { $('claimErr').hidden = true; $('modalClaim').hidden = false; });
  $('claimClose').addEventListener('click', function () { $('modalClaim').hidden = true; });
  function showClaimSuccess() { var m = $('modalClaimSuccess'); if (m) { m.hidden = false; } }
  $('claimContact').addEventListener('input', function () { this.value = this.value.replace(/\D/g, '').slice(0, 10); });

  $('claimForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = $('claimErr'); err.hidden = true;
    var f = {
      policyNo: $('claimPolicyNo').value.trim(), insured: $('claimInsured').value.trim(),
      patient: $('claimPatient').value.trim(), hospital: $('claimHospital').value.trim(),
      hospitalAddr: $('claimHospitalAddr').value.trim(), admission: $('claimAdmission').value,
      illness: $('claimIllness').value.trim(), contact: $('claimContact').value.trim()
    };
    if (!f.policyNo || !f.insured || !f.patient || !f.hospital || !f.hospitalAddr || !f.admission || !f.illness) {
      return fieldErr(err, 'Please fill in every field.');
    }
    if (!/^[0-9]{10}$/.test(f.contact)) { return fieldErr(err, 'Please enter a valid 10-digit contact number.'); }
    var products = 'CLAIM INTIMATION — Policy No: ' + f.policyNo + ' | Insured: ' + f.insured
      + ' | Patient: ' + f.patient + ' | Hospital: ' + f.hospital + ', ' + f.hospitalAddr
      + ' | Admitted: ' + f.admission + ' | Illness: ' + f.illness + ' | Contact: ' + f.contact;

    // OPTIMISTIC: confirm to the user immediately and run the two Google-Scripts
    // calls in the BACKGROUND. Waiting on both round-trips (a JSONP persist that can
    // queue behind other portal calls + an enquiry POST) is what made this feel slow.
    var btn = $('claimSubmit'); btn.disabled = false; btn.textContent = 'Submit claim';
    $('modalClaim').hidden = true; $('claimForm').reset();
    var cur = parseInt($('familyActiveClaims').textContent, 10); if (isNaN(cur)) { cur = 0; }
    $('familyActiveClaims').textContent = String(cur + 1); // optimistic +1
    showClaimSuccess();

    // Persist on the portal backend (feeds the POC's Claims feed + counter) AND email
    // Kevin via the enquiry Apps Script. Both are best-effort; reconcile/roll back after.
    var persist = gasGet({
      action: 'submitClaim', email: getEmail(),
      policyNo: f.policyNo, insured: f.insured, patient: f.patient, hospital: f.hospital,
      hospitalAddr: f.hospitalAddr, admission: f.admission, illness: f.illness, contact: f.contact
    }).then(function (r) { return !!(r && r.status === 'success'); }, function () { return false; });
    var mail = postEnquiry({ name: f.insured, email: profile.email || getEmail(), mobile: f.contact, products: products })
      .then(function () { return true; }, function () { return false; });
    Promise.all([persist, mail]).then(function (res) {
      var saved = res[0], mailed = res[1];
      if (saved) {
        loadFamily(); // reconcile the counter/feed to the authoritative server figure
      } else if (!mailed) {
        // Neither channel confirmed — undo the optimistic +1 and warn.
        var c2 = parseInt($('familyActiveClaims').textContent, 10);
        if (!isNaN(c2) && c2 > 0) { $('familyActiveClaims').textContent = String(c2 - 1); }
        status('err', 'We could not confirm your claim reached Kevin — please call him, or try again.');
      }
    });
  });

  // ---- Custom quote request (Add Policy tab) ----
  $('quoteForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = $('quoteErr'); err.hidden = true;
    var type = $('quotePolicyType').value.trim();
    if (type.length < 2) { return fieldErr(err, 'Please enter the policy type you want.'); }
    var details = $('quoteDetails').value.trim();
    var btn = $('quoteSubmit'); btn.disabled = true; btn.textContent = 'Sending…';
    var products = 'Custom quote request — ' + type + (details ? ' | Details: ' + details : '');
    postEnquiry({ name: getName(), email: profile.email || getEmail(), mobile: profile.phone || '', products: products })
      .then(function () { status('ok', 'Request sent — Kevin will get back to you.'); $('quoteForm').reset(); })
      .catch(function () { fieldErr(err, 'Could not send. Please try again.'); })
      .then(function () { btn.disabled = false; btn.textContent = 'Request quote'; });
  });

  // Website enquiry Apps Script (emails Kevin) — same endpoint the site forms use.
  // Separate from the portal endpoint; no-cors POST, so the reply is opaque.
  var ENQUIRY_ENDPOINT = 'https://script.google.com/macros/s/AKfycbwD5jcJdgk6hXAZAoy2Gz0h0IVaFkRMR2BBu3WkPH2dQ9CHxsVghtpu79TmmPqODpbY/exec';
  function postEnquiry(fields) {
    var data = new FormData();
    data.append('name', fields.name || 'Portal user');
    data.append('email', fields.email || '');
    data.append('mobile', fields.mobile || '');
    data.append('products', fields.products || '');
    data.append('botcheck', '');
    return fetch(ENQUIRY_ENDPOINT, { method: 'POST', body: data, mode: 'no-cors' });
  }

  $('profileForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = $('profileErr'); err.hidden = true;
    var phone = $('profilePhone').value.trim();
    if (phone && !/^[0-9]{10}$/.test(phone)) { return fieldErr(err, 'Please enter a valid 10-digit phone number.'); }
    var dob = $('profileDob') ? $('profileDob').value : '';

    var btn = $('profileSaveBtn'); btn.disabled = true; btn.textContent = 'Saving…';
    gasGet({ action: 'updateProfile', email: getEmail(), phone: phone, dob: dob })
      .then(function (data) {
        if (data && data.status === 'success') {
          profile.phone = String(data.phone || phone).trim();
          profile.dob = data.dob || dob || '';
          fillProfileModal();
          $('phoneWarning').hidden = !!profile.phone;
          status('ok', 'Profile updated.');
          $('modalProfile').hidden = true;
        } else {
          fieldErr(err, (data && data.message) || 'Could not save. Please try again.');
        }
      })
      .catch(function (e2) { fieldErr(err, e2.message || 'Network error. Please try again.'); })
      .then(function () { btn.disabled = false; btn.textContent = 'Save profile'; });
  });

  // ---- expandable dashboard panels (mutually exclusive) ----
  var activeDashboardPanel = null; // 'claims' | 'expired' | null

  function closeAllPanels() { activeDashboardPanel = null; }

  function isPendingDocs(status) { return /pending/i.test(status || ''); }

  // Claim documents use the same staged uploader (browse → preview → verify).
  function buildClaimUpload(claim) {
    var wrap = el('div', 'portal-claim-upload');
    var ref = claim.claimId || claim.policyType || 'claim';
    var uploader = buildUploader({
      title: 'Upload claim documents',
      accept: 'image/*,.heic,.heif,application/pdf',
      multiple: true,
      note: 'Photos or PDFs · up to 5 MB each',
      onCommit: function (files) { return uploadFiles(files, function (f) { return 'Claim ' + ref + ' — ' + f.name; }); }
    });
    var btn = el('button', 'btn btn-primary portal-claim-upload-btn', '＋ Upload documents');
    btn.type = 'button';
    btn.addEventListener('click', function () { uploader.open(); });
    wrap.appendChild(btn);
    wrap.appendChild(uploader.box);
    return wrap;
  }

  // A notification jump now switches to the relevant tab (claims → Claims,
  // renewal/expired → Documents where the Expired list lives).
  function scrollToPanel(name) {
    if (name === 'claims') { switchTab('tab-claims'); return; }
    // renewal/expired notifications land on Documents, showing the Expired filter.
    if (name === 'expired') {
      policyFilter = 'expired';
      document.querySelectorAll('#policyFilter .portal-filter-btn').forEach(function (o) {
        var on = o.getAttribute('data-filter') === 'expired';
        o.classList.toggle('is-active', on);
        o.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      renderPoliciesDocs();
    }
    switchTab('tab-documents');
  }

  // ============================================================
  // NOTIFICATIONS (in-app centre + OS notifications while open)
  // ============================================================
  var notifications = [];
  var notifTimer = null;
  var NOTIF_POLL_MS = 90000;

  function applyNotifications(data) {
    if (data && data.status === 'success') {
      notifications = data.notifications || [];
      renderNotifBadge(data.unread || 0);
      renderNotifList();
      maybeOsNotify();
    }
  }

  function loadNotifications() {
    gasGet({ action: 'getNotifications', email: getEmail() })
      .then(applyNotifications)
      .catch(function () { /* silent — notifications are non-critical */ });
  }

  function startNotifPolling() {
    if (notifTimer) { clearInterval(notifTimer); }
    notifTimer = setInterval(function () {
      // Don't poll a hidden/backgrounded tab — a slow poll would leak a connection
      // slot each cycle while nobody's looking. It resumes on the next visible tick.
      if (document.hidden) { return; }
      if (getEmail()) { loadNotifications(); } // both client and admin

    }, NOTIF_POLL_MS);
  }
  function stopNotifPolling() { if (notifTimer) { clearInterval(notifTimer); notifTimer = null; } }

  // Refresh notifications the instant the tab returns to the foreground, so new
  // alerts show immediately instead of waiting up to 90s for the next poll (the
  // hidden-tab poll skip above otherwise leaves a returning user stale). Only while
  // polling is active (logged in as client or admin).
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && notifTimer && getEmail()) { loadNotifications(); }
  });

  function renderNotifBadge(unread) {
    var badge = $('notifBadge');
    if (unread > 0) { badge.hidden = false; badge.textContent = unread > 9 ? '9+' : String(unread); }
    else { badge.hidden = true; badge.textContent = ''; }
  }

  function timeAgo(iso) {
    var d = new Date(iso); if (isNaN(d.getTime())) { return ''; }
    var mins = Math.round((Date.now() - d.getTime()) / 60000);
    if (mins < 1) { return 'just now'; }
    if (mins < 60) { return mins + 'm ago'; }
    var hrs = Math.round(mins / 60); if (hrs < 24) { return hrs + 'h ago'; }
    var days = Math.round(hrs / 24); if (days < 7) { return days + 'd ago'; }
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  }

  function renderNotifList() {
    var ul = $('notifList');
    ul.innerHTML = '';
    if (!notifications.length) { ul.appendChild(el('li', 'portal-empty', 'No notifications yet.')); return; }
    notifications.forEach(function (n) {
      var li = el('li', 'portal-notif-item' + (n.isRead ? '' : ' is-unread'));
      li.setAttribute('role', 'button'); li.tabIndex = 0;
      var body = el('div', 'portal-notif-body');
      body.appendChild(el('span', 'portal-notif-itemtitle', n.title || 'Notification'));
      body.appendChild(el('span', 'portal-notif-msg', n.message || ''));
      body.appendChild(el('span', 'portal-notif-time', timeAgo(n.createdAt)));
      li.appendChild(body);
      if (!n.isRead) { li.appendChild(el('span', 'portal-notif-dot')); }
      li.addEventListener('click', function () { onNotifClick(n); });
      li.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onNotifClick(n); } });
      ul.appendChild(li);
    });
  }

  function onNotifClick(n) {
    if (!n.isRead) {
      n.isRead = true;
      renderNotifBadge(notifications.filter(function (x) { return !x.isRead; }).length);
      renderNotifList();
      gasGet({ action: 'markNotificationRead', email: getEmail(), notificationId: n.notificationId }).catch(function () {});
    }
    closeNotifCenter();
    routeNotification(n);
  }

  function routeNotification(n) {
    if (isAdmin(getEmail())) { routeAdminNotif(n); return; }
    if (n.relatedType === 'claim') { scrollToPanel('claims'); }
    else if (n.relatedType === 'renewal') { scrollToPanel('expired'); }
  }

  // Admin notification click → open the person's account and reveal the relevant
  // thing. relatedId is "account|profileId|fileURL" (upload) or "account|profileId"
  // (new profile). pendingDocHighlight flags the file for renderViewList to flash.
  var pendingDocHighlight = '';
  function routeAdminNotif(n) {
    var parts = String(n.relatedId || '').split('|');
    var acctEmail = (parts[0] || '').trim();
    if (!acctEmail) { return; }
    var u = (allUsers || []).filter(function (x) { return (x.email || '').toLowerCase() === acctEmail.toLowerCase(); })[0] || { email: acctEmail };
    // Surface this account in the (paginated) client list.
    var search = $('clientSearch');
    if (search) { search.value = acctEmail; search.dispatchEvent(new Event('input', { bubbles: true })); }
    if (n.relatedType === 'client_upload') {
      pendingDocHighlight = (parts[2] || '').trim(); // fileURL — renderViewList flashes it
      viewClient(u);
      var vf = $('viewingFolder'); if (vf) { setTimeout(function () { vf.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 120); }
    } else if (n.relatedType === 'profile_created') {
      viewClient(u);
      // Open this account's family-profiles accordion so the new profile is visible.
      setTimeout(function () {
        var acc = document.querySelector('.portal-subaccordion[data-parent="' + acctEmail.toLowerCase() + '"]');
        if (acc) {
          acc.hidden = false;
          var row = acc.closest('.portal-user-li'); if (row) { row.classList.add('is-expanded'); }
          loadAdminSubProfiles(u, acc);
          acc.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 160);
    }
  }

  function openNotifCenter() {
    $('notifCenter').hidden = false;
    $('notifBell').setAttribute('aria-expanded', 'true');
  }
  function closeNotifCenter() {
    $('notifCenter').hidden = true;
    $('notifBell').setAttribute('aria-expanded', 'false');
  }

  $('notifBell').addEventListener('click', function (e) {
    e.stopPropagation();
    if ($('notifCenter').hidden) { openNotifCenter(); } else { closeNotifCenter(); }
  });
  // Close when clicking outside the centre or bell.
  document.addEventListener('click', function (e) {
    if ($('notifCenter').hidden) { return; }
    if (!$('notifCenter').contains(e.target) && e.target !== $('notifBell') && !$('notifBell').contains(e.target)) { closeNotifCenter(); }
  });

  $('notifMarkAll').addEventListener('click', function () {
    notifications.forEach(function (n) { n.isRead = true; });
    renderNotifBadge(0); renderNotifList();
    gasGet({ action: 'markAllNotificationsRead', email: getEmail() }).catch(function () {});
  });

  // ---- OS notifications (local; fired for genuinely new items while open) ----
  function shownIds() { try { return JSON.parse(localStorage.getItem('notifShownIds') || '[]'); } catch (e) { return []; } }
  function saveShownIds(ids) { localStorage.setItem('notifShownIds', JSON.stringify(ids.slice(-100))); }

  function maybeOsNotify() {
    if (!('Notification' in window) || Notification.permission !== 'granted') { return; }
    var seen = shownIds();
    var fresh = notifications.filter(function (n) { return !n.isRead && seen.indexOf(n.notificationId) < 0; });
    // First ever run: baseline (don't replay old alerts as OS pop-ups).
    if (localStorage.getItem('notifShownInit') !== '1') {
      localStorage.setItem('notifShownInit', '1');
      saveShownIds(seen.concat(notifications.map(function (n) { return n.notificationId; })));
      return;
    }
    if (!fresh.length || !navigator.serviceWorker) { return; }
    navigator.serviceWorker.ready.then(function (reg) {
      fresh.slice(0, 3).forEach(function (n) {
        reg.showNotification(n.title || 'Insure It With Kevin', {
          body: n.message || '', icon: '/icons/icon-192.png', badge: '/icons/icon-192.png',
          tag: n.notificationId, data: { url: '/portal.html#' + (n.relatedType || '') }
        });
      });
    }).catch(function () {});
    saveShownIds(seen.concat(fresh.map(function (n) { return n.notificationId; })));
  }

  // SW tells us an OS notification was tapped → route to the right panel.
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', function (e) {
      if (e.data && e.data.type === 'notification-click') {
        var url = e.data.url || '';
        if (url.indexOf('claim') >= 0) { scrollToPanel('claims'); }
        else if (url.indexOf('renewal') >= 0 || url.indexOf('expired') >= 0) { scrollToPanel('expired'); }
      }
    });
  }

  // ---- push opt-in (2nd+ visit, permission still undecided) ----
  function maybeShowPushOptin() {
    if (!('Notification' in window)) { return; }
    var visits = (parseInt(localStorage.getItem('portalVisitCount'), 10) || 0) + 1;
    localStorage.setItem('portalVisitCount', String(visits));
    var show = visits >= 2 && Notification.permission === 'default' && localStorage.getItem('pushOptinDismissed') !== '1';
    $('pushOptin').hidden = !show;
  }

  $('pushEnable').addEventListener('click', function () {
    $('pushOptin').hidden = true;
    if (!('Notification' in window)) { return; }
    Notification.requestPermission().then(function (perm) {
      if (perm === 'granted') { status('ok', 'Notifications enabled — we\'ll alert you about renewals and claims.'); }
      else if (perm === 'denied') { status('err', 'Notifications are blocked. You can re-enable them in your browser settings.'); }
    });
  });
  $('pushDismiss').addEventListener('click', function () {
    localStorage.setItem('pushOptinDismissed', '1');
    $('pushOptin').hidden = true;
  });

  // ============================================================
  // FAMILY SUB-PROFILES (relational accounts + shared modal)
  //   One modal, used by both the admin (for any client) and the client (for
  //   themselves). Backend: createSubProfile/updateSubProfile/deleteSubProfile/
  //   getSubProfiles. Deleting a profile never touches its uploaded documents.
  // ============================================================
  var subCtx = null;         // { mode, parentEmail, parentName, isAdmin, profile }
  var spStaged = [];         // staged files [{ file, expiry }] in the modal
  var clientDocsCache = [];  // this client's docs, for per-sub-profile reveal

  function openSubProfileModal(ctx) {
    subCtx = ctx; spStaged = [];
    var isEdit = ctx.mode === 'edit', p = ctx.profile || {};
    $('subProfileTitle').textContent = isEdit
      ? ('Editing profile: ' + (p.name || 'member'))
      : ('Making new profile for ' + (ctx.parentName || 'this account'));
    $('spName').value = isEdit ? (p.name || '') : '';
    $('spDob').value = isEdit ? (p.dob || '') : '';
    $('spEmail').value = isEdit ? (p.profileEmail || '') : '';
    $('spPhone').value = isEdit ? (p.phone || '') : '';
    $('spRelation').value = isEdit ? (p.relation || '') : '';
    $('spSumInsured').value = (isEdit && p.sumInsured) ? String(p.sumInsured) : '';
    renderSpStaged(); $('spError').hidden = true;
    $('spSubmitBtn').disabled = false; $('spSubmitBtn').textContent = 'Submit';
    // Delete appears when editing an existing profile — for the account holder
    // managing their own family, and for the admin. (Dependent members never reach
    // this modal — their family view is read-only, no Edit button.)
    $('spDeleteBtn').hidden = !isEdit;
    $('modalSubProfile').hidden = false;
    $('spName').focus();
  }
  function closeSubProfileModal() { $('modalSubProfile').hidden = true; subCtx = null; spStaged = []; renderSpStaged(); }

  // Multi-file drag-drop staging in the profile modal, each file with its expiry.
  function renderSpStaged() {
    var ul = $('spStaged'); if (!ul) { return; }
    ul.innerHTML = '';
    spStaged.forEach(function (item, i) {
      var li = el('li', 'portal-staged-item');
      var meta = el('div', 'portal-staged-meta');
      meta.appendChild(el('span', 'portal-staged-name', item.file.name));
      meta.appendChild(el('span', 'portal-staged-size', formatBytes(item.file.size)));
      li.appendChild(meta);
      var exp = document.createElement('input');
      exp.type = 'date'; exp.className = 'f portal-staged-expiry'; exp.value = item.expiry || '';
      exp.setAttribute('aria-label', 'Expiry date for ' + item.file.name);
      exp.addEventListener('change', function () { item.expiry = this.value; });
      li.appendChild(exp);
      var rm = el('button', 'portal-staged-remove', '×'); rm.type = 'button';
      rm.setAttribute('aria-label', 'Remove ' + item.file.name);
      rm.addEventListener('click', function () { spStaged.splice(i, 1); renderSpStaged(); });
      li.appendChild(rm);
      ul.appendChild(li);
    });
  }
  function addSpFiles(fileList) {
    var rejected = 0;
    Array.prototype.slice.call(fileList || []).forEach(function (f) {
      if (f.size > MAX_FILE) { rejected++; return; }
      if (!spStaged.some(function (s) { return s.file.name === f.name && s.file.size === f.size; })) {
        spStaged.push({ file: f, expiry: '' });
      }
    });
    if (rejected) { fieldErr($('spError'), rejected + ' file' + (rejected > 1 ? 's' : '') + ' over 5 MB skipped.'); }
    else { $('spError').hidden = true; }
    renderSpStaged();
  }
  $('spFile').addEventListener('change', function () { addSpFiles(this.files); this.value = ''; });
  (function () {
    var dz = $('spDrop'); if (!dz) { return; }
    ['dragenter', 'dragover'].forEach(function (ev) { dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('is-drag'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove('is-drag'); }); });
    dz.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files) { addSpFiles(e.dataTransfer.files); } });
  })();
  $('spCancelBtn').addEventListener('click', closeSubProfileModal);

  $('subProfileForm').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!subCtx) { return; }
    var err = $('spError'); err.hidden = true;
    var name = $('spName').value.trim(), dob = $('spDob').value, email = $('spEmail').value.trim();
    var phone = $('spPhone').value.trim(), relation = $('spRelation').value;
    if (name.length < 2) { return fieldErr(err, 'Please enter a name.'); }
    if (!dob) { return fieldErr(err, 'Please enter a date of birth.'); }
    if (!EMAIL_RE.test(email)) { return fieldErr(err, 'Please enter a valid email address.'); }
    if (phone && !/^[0-9]{10}$/.test(phone)) { return fieldErr(err, 'Phone must be 10 digits, or leave it blank.'); }
    if (!relation) { return fieldErr(err, 'Please choose the relation.'); }

    var btn = $('spSubmitBtn'); btn.disabled = true; btn.textContent = 'Saving…';
    var sumInsured = parseInt(($('spSumInsured').value || '').replace(/[^\d]/g, ''), 10) || 0;
    var payload = { email: getEmail(), name: name, dob: dob, profileEmail: email, phone: phone, relation: relation, sumInsured: sumInsured };
    if (subCtx.mode === 'create') { payload.action = 'createSubProfile'; payload.parentEmail = subCtx.parentEmail; }
    else { payload.action = 'updateSubProfile'; payload.profileId = subCtx.profile.profileId; }

    function fail(msg) { fieldErr(err, msg); btn.disabled = false; btn.textContent = 'Submit'; }

    function proceed() {
      // Every attached document needs an expiry date (like "Send a policy").
      if (spStaged.some(function (s) { return !s.expiry; })) { return fail('Please set an expiry date for every document.'); }
      // 1) Create/update the profile (small payload → readable JSONP), then
      // 2) upload each staged file separately (base64 needs a no-cors POST),
      //    linked to the profile with its own expiry.
      gasGet(payload).then(function (data) {
        if (!data || data.status !== 'success') { return fail((data && data.message) || 'Could not save.'); }
        var profileId = (subCtx.mode === 'create') ? data.profileId : subCtx.profile.profileId;
        uploadSpFiles(profileId, 0);
      }).catch(function (e2) { fail(e2.message || 'Network error.'); });
    }

    // Uploads staged files one-by-one, then closes + refreshes.
    function uploadSpFiles(profileId, idx) {
      if (idx >= spStaged.length) {
        var hadFiles = spStaged.length > 0, ctx = subCtx;
        closeSubProfileModal(); status('ok', 'Saved.');
        setTimeout(function () { refreshAfterSubProfile(ctx); }, hadFiles ? 1200 : 0);
        return;
      }
      var item = spStaged[idx];
      readB64(item.file).then(function (b64) {
        var up = { email: getEmail(), profileId: profileId, expiryDate: item.expiry,
          fileName: item.file.name, mimeType: item.file.type || 'application/octet-stream', fileData: b64 };
        if (subCtx.isAdmin) { up.action = 'adminUpload'; up.targetEmail = subCtx.parentEmail; }
        else { up.action = 'clientUpload'; up.profileEmail = ($('spEmail').value || '').trim().toLowerCase(); }
        return gasUpload(up);
      }).then(function () { uploadSpFiles(profileId, idx + 1); })
        .catch(function (e2) { fail((e2 && e2.message) || 'A document failed to upload.'); });
    }

    // Profiles may share an email (no dedupe) — only account registration checks for
    // a duplicate email. Go straight to save.
    proceed();
  });

  $('spDeleteBtn').addEventListener('click', function () {
    if (!subCtx || subCtx.mode !== 'edit') { return; }
    if (!window.confirm('Delete this profile? Their uploaded documents will NOT be removed.')) { return; }
    var btn = this; btn.disabled = true; btn.textContent = 'Deleting…';
    gasGet({ action: 'deleteSubProfile', email: getEmail(), profileId: subCtx.profile.profileId })
      .then(function (data) {
        if (data && data.status === 'success') { var ctx = subCtx; closeSubProfileModal(); status('ok', 'Profile deleted.'); refreshAfterSubProfile(ctx); }
        else { status('err', (data && data.message) || 'Could not delete.'); }
      })
      .catch(function (e2) { status('err', e2.message || 'Could not delete.'); })
      .then(function () { btn.disabled = false; btn.textContent = 'Delete'; });
  });

  function refreshAfterSubProfile(ctx) {
    if (ctx && ctx.isAdmin) { reloadAdminSubProfiles(ctx.parentEmail); }
    else { loadFamilyProfiles(); loadFamily(); }
  }

  function docCountLabel(n) {
    if (!n) { return ''; }
    return n + (n === 1 ? ' document' : ' documents');
  }

  // ---- client "Family Profiles" section ----
  function loadFamilyProfiles() {
    var wrap = $('familyProfilesList');
    wrap.innerHTML = ''; wrap.appendChild(el('div', 'portal-empty', 'Loading…'));
    // A dependent member views the POC's roster (read-only); a POC views their own.
    var parent = (family && family.pocEmail) || getEmail();
    gasGet({ action: 'getSubProfiles', email: getEmail(), parentEmail: parent })
      .then(function (data) { renderFamilyProfiles((data && data.status === 'success' && data.profiles) || []); })
      .catch(function () { wrap.innerHTML = ''; wrap.appendChild(el('div', 'portal-empty', 'Could not load.')); });
  }

  function renderFamilyProfiles(profiles) {
    var wrap = $('familyProfilesList');
    wrap.innerHTML = '';
    var list = (profiles || []).slice();
    // A dependent member sees the WHOLE family: the POC at the top, then their
    // relatives — but NOT their own card (redundant; their details are shown
    // elsewhere on the page). A POC sees just the dependents they manage.
    if (isMember()) {
      list = list.filter(function (p) { return String(p.profileId) !== String(family.myProfileId); });
      if (family.pocEmail) {
        list.unshift({ isPoc: true, profileId: '', name: family.pocName || 'Primary account holder', relation: 'Primary · POC', profileEmail: family.pocEmail, dob: family.pocDob });
      }
    }
    if (!list.length) {
      wrap.appendChild(el('div', 'portal-empty', isMember() ? 'No family members linked yet.' : 'No family members yet — add one to get started.'));
      return;
    }
    list.forEach(function (p) {
      var card = el('div', 'portal-famcard' + (p.isPoc ? ' portal-famcard-poc' : ''));
      var head = el('div', 'portal-famcard-head');
      var info = el('div', 'portal-famcard-info');
      var nameRow = el('div', 'portal-famcard-name');
      nameRow.appendChild(document.createTextNode(p.name || 'Member'));
      if (!p.isPoc && p.profileId && family.myProfileId && String(p.profileId) === String(family.myProfileId)) {
        nameRow.appendChild(el('span', 'portal-member-rel portal-member-you', 'You'));
      }
      if (p.relation) { nameRow.appendChild(el('span', 'portal-member-rel', p.relation)); }
      info.appendChild(nameRow);
      var meta = []; if (p.profileEmail) { meta.push(p.profileEmail); } if (p.dob) { meta.push('DOB ' + fmtDate(p.dob)); }
      if (docCountLabel(p.docCount)) { meta.push(docCountLabel(p.docCount)); }
      if (meta.length) { info.appendChild(el('div', 'portal-famcard-meta', meta.join(' · '))); }
      head.appendChild(info);

      var actions = el('div', 'portal-famcard-actions');
      var docsWrap = el('ul', 'portal-doclist portal-famcard-docs'); docsWrap.hidden = true;
      // Documents: the POC card pulls the POC's own docs (by email); a member card
      // pulls that member's docs (by profileId). A dependent member views only, so
      // docRow is rendered read-only (no Delete).
      var docsBtn = el('button', 'portal-famcard-btn', 'Documents'); docsBtn.type = 'button';
      actions.appendChild(docsBtn);
      docsBtn.addEventListener('click', function () {
        if (!docsWrap.hidden) { docsWrap.hidden = true; return; }
        docsWrap.innerHTML = ''; docsWrap.appendChild(el('li', 'portal-empty', 'Loading…')); docsWrap.hidden = false;
        var req = p.isPoc
          ? gasGet({ action: 'getDocuments', email: family.pocEmail })
          : gasGet({ action: 'getProfileDocs', email: getEmail(), profileId: p.profileId, profileEmail: p.profileEmail });
        req.then(function (data) {
          var docs = (data && data.documents) || [];
          docsWrap.innerHTML = '';
          if (!docs.length) { docsWrap.appendChild(el('li', 'portal-empty', 'No documents yet.')); }
          else { docs.forEach(function (d) { docsWrap.appendChild(docRow(d, isMember())); }); }
        }).catch(function () { docsWrap.innerHTML = ''; docsWrap.appendChild(el('li', 'portal-empty', 'Could not load.')); });
      });
      // Editing a family member is POC-only (never a dependent member, never the POC card).
      if (!p.isPoc && !isMember()) {
        var editBtn = el('button', 'portal-famcard-btn', 'Edit'); editBtn.type = 'button';
        actions.appendChild(editBtn);
        editBtn.addEventListener('click', function () {
          openSubProfileModal({ mode: 'edit', parentEmail: getEmail(), parentName: getName(), isAdmin: false, profile: p });
        });
      }
      head.appendChild(actions);
      card.appendChild(head);
      card.appendChild(docsWrap);
      wrap.appendChild(card);
    });
  }

  $('addFamilyProfileBtn').addEventListener('click', function () {
    openSubProfileModal({ mode: 'create', parentEmail: getEmail(), parentName: getName(), isAdmin: false });
  });

  // ---- admin accordion helpers (used by userRow) ----
  function loadAdminSubProfiles(u, accordion) {
    accordion.innerHTML = ''; accordion.appendChild(el('div', 'portal-empty', 'Loading…'));
    gasGet({ action: 'getSubProfiles', email: getEmail(), parentEmail: u.email })
      .then(function (data) {
        accordion.dataset.loaded = '1';
        renderAdminSubProfiles(u, accordion, (data && data.status === 'success' && data.profiles) || []);
      })
      .catch(function () { accordion.innerHTML = ''; accordion.appendChild(el('div', 'portal-empty', 'Could not load.')); });
  }
  function renderAdminSubProfiles(u, accordion, profiles) {
    accordion.innerHTML = '';
    if (!profiles.length) { accordion.appendChild(el('div', 'portal-empty', 'No sub-profiles yet.')); return; }
    profiles.forEach(function (p) {
      var row = el('div', 'portal-subrow');
      var info = el('div', 'portal-subrow-info');
      var nm = el('div', 'portal-subrow-name'); nm.appendChild(document.createTextNode(p.name || 'Member'));
      if (p.relation) { nm.appendChild(el('span', 'portal-member-rel', p.relation)); }
      info.appendChild(nm);
      var meta = [p.profileEmail, p.dob ? 'DOB ' + fmtDate(p.dob) : '', p.sumInsured ? 'SI ' + inr(p.sumInsured) : '', docCountLabel(p.docCount)].filter(Boolean).join(' · ');
      if (meta) { info.appendChild(el('div', 'portal-subrow-meta', meta)); }
      row.appendChild(info);
      var actions = el('div', 'portal-subrow-actions');
      var viewBtn = el('button', 'portal-subrow-btn', 'View'); viewBtn.type = 'button';
      var editBtn = el('button', 'portal-subrow-btn', 'Edit'); editBtn.type = 'button';
      viewBtn.addEventListener('click', function () { viewSubProfile(u, p); });
      editBtn.addEventListener('click', function () {
        openSubProfileModal({ mode: 'edit', parentEmail: u.email, parentName: fullName(u) || u.email, isAdmin: true, profile: p });
      });
      actions.appendChild(viewBtn); actions.appendChild(editBtn);
      row.appendChild(actions);
      accordion.appendChild(row);
    });
  }

  // Show a sub-profile's linked policies + documents in the admin viewing panel.
  function viewSubProfile(u, sub) {
    selectedUser = u; // keep the parent linked (don't re-render — that would collapse the accordion)
    $('viewingName').textContent = sub.name || 'profile';
    $('viewAccountSIRow').hidden = true; // account SI is set on the account, not per profile
    $('adminDocsLabel').textContent = '📋 Policies';
    $('clientDocsLabel').textContent = '📎 Documents';
    $('viewingFolder').hidden = false;
    var pList = $('adminDocsList'), dList = $('clientDocsList');
    pList.innerHTML = ''; pList.appendChild(el('li', 'portal-empty', 'Loading…'));
    dList.innerHTML = ''; dList.appendChild(el('li', 'portal-empty', 'Loading…'));
    var matches = function (x) { return sub.profileId && String(x.profileId || '') === String(sub.profileId); };
    // Structured policies for this profile (from the parent's family data).
    gasGet({ action: 'getFamily', email: u.email })
      .then(function (data) { renderPolicyList(pList, ((data && data.policies) || []).filter(matches), 'No policies linked to this profile yet.'); })
      .catch(function () { pList.innerHTML = ''; pList.appendChild(el('li', 'portal-empty', 'Could not load.')); });
    // Documents for this individual — by ProfileID, ProfileEmail, or their own uploads.
    gasGet({ action: 'getProfileDocs', email: getEmail(), profileId: sub.profileId, profileEmail: sub.profileEmail })
      .then(function (data) { renderViewList(dList, (data && data.documents) || [], 'No documents for this profile yet.'); })
      .catch(function () { dList.innerHTML = ''; dList.appendChild(el('li', 'portal-empty', 'Could not load.')); });
  }

  function renderPolicyList(ul, policies, emptyMsg) {
    ul.innerHTML = '';
    if (!policies.length) { ul.appendChild(el('li', 'portal-empty', emptyMsg)); return; }
    policies.forEach(function (p) {
      var li = el('li');
      var main = el('div', 'portal-doc-main');
      main.appendChild(el('span', 'portal-doc-poltitle', (p.policyType || 'Policy') + (p.insurer ? ' · ' + p.insurer : '')));
      var bits = [];
      if (p.premiumAmount) { bits.push('₹' + Math.round(Number(p.premiumAmount)).toLocaleString('en-IN')); }
      if (p.renewalDate) { bits.push('Renews ' + fmtDate(p.renewalDate)); }
      if (bits.length) { main.appendChild(el('span', 'portal-doc-meta', bits.join(' · '))); }
      li.appendChild(main);
      ul.appendChild(li);
    });
  }
  function reloadAdminSubProfiles(parentEmail) {
    var pe = (parentEmail || '').toLowerCase();
    var acc = document.querySelector('.portal-subaccordion[data-parent="' + pe + '"]');
    if (acc && !acc.hidden) {
      var u = allUsers.filter(function (x) { return (x.email || '').toLowerCase() === pe; })[0] || { email: parentEmail };
      loadAdminSubProfiles(u, acc);
    }
  }

  // ============================================================
  // ADMIN DASHBOARD
  // ============================================================
  var adminFile = null;

  // Admin client list state (search + pagination + click-to-view).
  var PAGE_SIZE = 5;
  var allUsers = [];
  var filteredUsers = [];
  var usersPage = 1;
  var selectedUser = null;

  function fullName(u) { return ((u.firstName || '') + ' ' + (u.lastName || '')).trim(); }

  function loadAdmin() {
    var list = $('usersList');
    list.innerHTML = ''; list.appendChild(el('li', 'portal-empty', 'Loading…'));
    $('usersPagerTop').hidden = true; $('usersPagerBottom').hidden = true;
    selectedUser = null; $('viewingFolder').hidden = true;
    loadNotifications(); startNotifPolling(); // admin gets upload / new-profile alerts

    gasGet({ action: 'getAllUsers', email: getEmail() })
      .then(function (data) {
        if (!data || data.status !== 'success') { throw new Error((data && data.message) || 'Could not load users.'); }
        allUsers = data.users || [];
        filteredUsers = allUsers.slice();
        usersPage = 1;
        populateSendSelect(allUsers);
        renderUsers();
      })
      .catch(function (e2) {
        list.innerHTML = ''; list.appendChild(el('li', 'portal-empty', 'Could not load.'));
        status('err', e2.message || 'Could not load users.');
      });
  }

  // The "Send a policy" dropdown always lists every client (not paginated).
  function populateSendSelect(users) {
    var sel = $('adminTargetUser');
    sel.innerHTML = '<option value="" disabled selected>Select a client…</option>';
    users.forEach(function (u) {
      var opt = el('option', null, (fullName(u) || u.email) + ' — ' + u.email);
      opt.value = u.email;
      sel.appendChild(opt);
    });
  }

  function renderUsers() {
    var list = $('usersList');
    list.innerHTML = '';
    if (!filteredUsers.length) {
      list.appendChild(el('li', 'portal-empty', allUsers.length ? 'No clients match your search.' : 'No clients registered yet.'));
      renderPager(0);
      return;
    }
    var totalPages = Math.ceil(filteredUsers.length / PAGE_SIZE);
    if (usersPage > totalPages) { usersPage = totalPages; }
    if (usersPage < 1) { usersPage = 1; }
    var start = (usersPage - 1) * PAGE_SIZE;
    filteredUsers.slice(start, start + PAGE_SIZE).forEach(function (u) { list.appendChild(userRow(u)); });
    renderPager(totalPages);
  }

  function userRow(u) {
    var li = el('li', 'portal-user-li');

    var row = el('div', 'portal-user-row');
    row.tabIndex = 0; row.setAttribute('role', 'button');

    var chevron = el('button', 'portal-user-chevron', '›'); chevron.type = 'button';
    chevron.setAttribute('aria-label', 'Show family profiles');
    row.appendChild(chevron);

    var box = el('div', 'portal-user-box');
    box.appendChild(el('div', 'portal-user-name', fullName(u) || u.email));
    box.appendChild(el('div', 'portal-user-email', u.email));
    row.appendChild(box);

    var right = el('div', 'portal-user-actions');
    var createBtn = el('button', 'portal-user-create', '＋ Create Profile'); createBtn.type = 'button';
    right.appendChild(createBtn);
    right.appendChild(el('span', 'portal-user-view', 'View ›'));
    row.appendChild(right);

    if (selectedUser && (selectedUser.email || '').toLowerCase() === (u.email || '').toLowerCase()) {
      row.classList.add('is-selected');
    }
    row.addEventListener('click', function () { viewClient(u); });
    row.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); viewClient(u); } });

    // Nested accordion of this account's sub-profiles.
    var accordion = el('div', 'portal-subaccordion'); accordion.hidden = true;
    accordion.dataset.parent = (u.email || '').toLowerCase();
    chevron.addEventListener('click', function (e) {
      e.stopPropagation();
      var opening = accordion.hidden;
      accordion.hidden = !opening;
      li.classList.toggle('is-expanded', opening);
      if (opening && accordion.dataset.loaded !== '1') { loadAdminSubProfiles(u, accordion); }
    });
    createBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      openSubProfileModal({ mode: 'create', parentEmail: u.email, parentName: fullName(u) || u.email, isAdmin: true });
    });

    li.appendChild(row);
    li.appendChild(accordion);
    return li;
  }

  // Pagination controls (rendered identically above and below the list).
  function renderPager(totalPages) {
    [$('usersPagerTop'), $('usersPagerBottom')].forEach(function (p) {
      p.innerHTML = '';
      if (totalPages <= 1) { p.hidden = true; return; }
      p.hidden = false;
      p.appendChild(pageBtn('‹', usersPage - 1, usersPage === 1, false));
      for (var i = 1; i <= totalPages; i++) { p.appendChild(pageBtn(String(i), i, false, i === usersPage)); }
      p.appendChild(pageBtn('›', usersPage + 1, usersPage === totalPages, false));
    });
  }

  function pageBtn(label, goTo, disabled, active) {
    var b = el('button', 'portal-page-btn' + (active ? ' is-active' : ''), label);
    b.type = 'button';
    if (disabled) { b.disabled = true; }
    b.addEventListener('click', function () { usersPage = goTo; renderUsers(); });
    return b;
  }

  // Show a chosen client's documents (admin-sent + client-uploaded).
  function viewClient(u) {
    selectedUser = u;
    renderUsers(); // refresh the highlight
    var sel = $('adminTargetUser'); if (sel) { sel.value = u.email; } // pre-select them for sending
    $('adminDocsLabel').textContent = '📨 Sent by you';
    $('clientDocsLabel').textContent = '📎 Uploaded by client';
    $('viewingName').textContent = fullName(u) || u.email;
    $('viewingFolder').hidden = false;
    // Account-level Sum Insured editor (this view only, not sub-profiles).
    $('viewAccountSIRow').hidden = false;
    $('viewAccountSI').value = ''; $('viewAccountSIHint').textContent = 'Loading…';
    gasGet({ action: 'getProfile', email: u.email }).then(function (r) {
      if (r && r.status === 'success' && r.sumInsured) { $('viewAccountSI').value = String(r.sumInsured); }
      $('viewAccountSIHint').textContent = '';
    }).catch(function () { $('viewAccountSIHint').textContent = ''; });
    loadClientDocs(u.email);
  }

  function loadClientDocs(email) {
    var aList = $('adminDocsList'), cList = $('clientDocsList');
    aList.innerHTML = ''; aList.appendChild(el('li', 'portal-empty', 'Loading…'));
    cList.innerHTML = ''; cList.appendChild(el('li', 'portal-empty', 'Loading…'));
    gasGet({ action: 'getDocuments', email: email })
      .then(function (data) {
        var docs = (data && data.documents) || [];
        var sent = docs.filter(function (d) { return (d.uploadedBy || '').toLowerCase() === 'admin'; });
        var uploaded = docs.filter(function (d) { return (d.uploadedBy || '').toLowerCase() !== 'admin'; });
        renderViewList(aList, sent, 'You haven\'t sent any policies yet.');
        renderViewList(cList, uploaded, 'This client hasn\'t uploaded anything.');
      })
      .catch(function (e2) {
        aList.innerHTML = ''; aList.appendChild(el('li', 'portal-empty', 'Could not load.'));
        cList.innerHTML = ''; cList.appendChild(el('li', 'portal-empty', 'Could not load.'));
        status('err', e2.message || 'Could not load client documents.');
      });
  }

  // Generic confirm dialog → Promise<boolean>.
  var confirmResolver = null;
  function portalConfirm(message, opts) {
    opts = opts || {};
    $('confirmMsg').textContent = message;
    $('confirmTitle').textContent = opts.title || 'Are you sure?';
    $('confirmYes').textContent = opts.yes || 'Remove';
    $('modalConfirm').hidden = false;
    $('confirmNo').focus(); // a stray Enter cancels rather than confirms
    return new Promise(function (resolve) { confirmResolver = resolve; });
  }
  function closeConfirm(val) {
    $('modalConfirm').hidden = true;
    if (confirmResolver) { confirmResolver(val); confirmResolver = null; }
  }
  $('confirmYes').addEventListener('click', function () { closeConfirm(true); });
  $('confirmNo').addEventListener('click', function () { closeConfirm(false); });

  // Document rows for the admin viewing panel: shows expiry, and a soft-delete
  // (trash) that unlinks the document from the user's view (physical file kept).
  function renderViewList(ul, docs, emptyMsg) {
    ul.innerHTML = '';
    if (!docs.length) { ul.appendChild(el('li', 'portal-empty', emptyMsg)); return; }
    docs.forEach(function (d) {
      var li = el('li');
      // Flash the file the admin arrived at via a "new upload" notification click.
      if (pendingDocHighlight && d.fileURL && d.fileURL === pendingDocHighlight) {
        li.classList.add('portal-doc-highlight');
        pendingDocHighlight = '';
        setTimeout(function () { li.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 80);
      }
      var main = el('div', 'portal-doc-main');
      var a = el('a', null, d.fileName || 'Document');
      a.href = d.fileURL || '#'; a.target = '_blank'; a.rel = 'noopener';
      main.appendChild(a);
      var bits = [];
      if (d.timestamp) { bits.push(new Date(d.timestamp).toLocaleDateString()); }
      if (d.expiryDate) { bits.push('Expires ' + fmtDate(d.expiryDate)); }
      if (bits.length) { main.appendChild(el('span', 'portal-doc-meta', bits.join(' · '))); }
      li.appendChild(main);
      // Soft delete (admin). Small payload → JSONP GET returns a readable status.
      li.appendChild(docMenu(d.fileName, function (btn) {
        portalConfirm('Remove "' + (d.fileName || 'this document') + '" from the client’s portal?').then(function (ok) {
          if (!ok) { return; }
          btn.disabled = true;
          gasGet({ action: 'deleteDocument', email: getEmail(), fileURL: d.fileURL })
            .then(function (r) {
              if (r && r.status === 'success') {
                li.remove();
                if (!ul.children.length) { ul.appendChild(el('li', 'portal-empty', emptyMsg)); }
              } else { btn.disabled = false; status('err', (r && r.message) || 'Could not remove.'); }
            })
            .catch(function () { btn.disabled = false; status('err', 'Could not remove the document.'); });
        });
      }));
      ul.appendChild(li);
    });
  }

  function closeViewing() {
    selectedUser = null;
    $('viewingFolder').hidden = true;
    renderUsers();
  }

  // Search filters the full client list, resets to page 1.
  $('clientSearch').addEventListener('input', function () {
    var q = this.value.trim().toLowerCase();
    filteredUsers = !q ? allUsers.slice() : allUsers.filter(function (u) {
      return (fullName(u) + ' ' + (u.email || '')).toLowerCase().indexOf(q) >= 0;
    });
    usersPage = 1;
    renderUsers();
  });

  $('viewingClose').addEventListener('click', closeViewing);

  // Delete a client's login account (admin, bottom of the viewing panel). Login-only:
  // their data rows stay; they simply can't log in any more.
  $('deleteAccountBtn').addEventListener('click', function () {
    if (!selectedUser || !selectedUser.email) { return; }
    var email = selectedUser.email;
    portalConfirm('Delete the login account for ' + email + '?\n\nThey will no longer be able to log in. Their documents, policies and profiles stay on record. This cannot be undone.',
      { title: 'Delete account', yes: 'Delete account' })
      .then(function (ok) {
        if (!ok) { return; }
        var btn = $('deleteAccountBtn'); btn.disabled = true; btn.textContent = 'Deleting…';
        gasGet({ action: 'deleteAccount', email: getEmail(), targetEmail: email })
          .then(function (r) {
            if (r && r.status === 'success') { status('ok', 'Account deleted.'); $('viewingFolder').hidden = true; selectedUser = null; loadAdmin(); }
            else { status('err', (r && r.message) || 'Could not delete the account.'); }
          })
          .catch(function () { status('err', 'Could not delete the account.'); })
          .then(function () { btn.disabled = false; btn.textContent = '🗑 Delete this account'; });
      });
  });

  // ---- Admin "Send a Policy": multi-file, drag-drop, per-file expiry ----
  var adminStaged = []; // [{ file, expiry, si }]

  function renderAdminStaged() {
    var ul = $('adminStaged'); ul.innerHTML = '';
    adminStaged.forEach(function (item, i) {
      var li = el('li', 'portal-staged-item');
      var meta = el('div', 'portal-staged-meta');
      meta.appendChild(el('span', 'portal-staged-name', item.file.name));
      meta.appendChild(el('span', 'portal-staged-size', formatBytes(item.file.size)));
      li.appendChild(meta);
      var exp = document.createElement('input');
      exp.type = 'date'; exp.className = 'f portal-staged-expiry'; exp.value = item.expiry || '';
      exp.setAttribute('aria-label', 'Expiry date for ' + item.file.name);
      exp.addEventListener('change', function () { item.expiry = this.value; });
      li.appendChild(exp);
      var si = document.createElement('input');
      si.type = 'text'; si.inputMode = 'numeric'; si.className = 'f portal-staged-si';
      si.placeholder = 'Sum Insured ₹'; si.value = item.si || '';
      si.setAttribute('aria-label', 'Sum Insured for ' + item.file.name);
      si.addEventListener('input', function () { item.si = this.value.replace(/[^\d]/g, ''); this.value = item.si; });
      li.appendChild(si);
      var rm = el('button', 'portal-staged-remove', '×'); rm.type = 'button';
      rm.setAttribute('aria-label', 'Remove ' + item.file.name);
      rm.addEventListener('click', function () { adminStaged.splice(i, 1); renderAdminStaged(); });
      li.appendChild(rm);
      ul.appendChild(li);
    });
  }
  function addAdminFiles(fileList) {
    // Internal admin tool → no size / type / quantity limit enforced.
    Array.prototype.slice.call(fileList || []).forEach(function (f) {
      if (!adminStaged.some(function (s) { return s.file.name === f.name && s.file.size === f.size; })) {
        adminStaged.push({ file: f, expiry: '', si: '' });
      }
    });
    renderAdminStaged();
  }
  $('adminUploadInput').addEventListener('change', function () { addAdminFiles(this.files); this.value = ''; });
  var adminDrop = $('adminDrop');
  ['dragenter', 'dragover'].forEach(function (ev) { adminDrop.addEventListener(ev, function (e) { e.preventDefault(); adminDrop.classList.add('is-drag'); }); });
  ['dragleave', 'drop'].forEach(function (ev) { adminDrop.addEventListener(ev, function (e) { e.preventDefault(); adminDrop.classList.remove('is-drag'); }); });
  adminDrop.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files) { addAdminFiles(e.dataTransfer.files); } });

  $('adminSendForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = $('adminErr'); err.hidden = true;
    var target = $('adminTargetUser').value;
    var profileId = ''; // documents attach to the account (POC); no per-profile targeting
    if (!target) { return fieldErr(err, 'Please select a client.'); }
    if (!adminStaged.length) { return fieldErr(err, 'Please add at least one file to send.'); }
    if (adminStaged.some(function (s) { return !s.expiry; })) { return fieldErr(err, 'Please set an expiry date for every file.'); }

    var btn = $('adminSendBtn'); btn.disabled = true; btn.textContent = 'Sending…';
    var total = adminStaged.length, i = 0;
    // Send each file (with its own expiry) in sequence; the backend fires one
    // "new policy document" notification per account+profile+day.
    function next() {
      if (i >= total) {
        status('ok', total + ' document' + (total > 1 ? 's' : '') + ' sent to ' + target + '.');
        adminStaged = []; renderAdminStaged();
        if (selectedUser && (selectedUser.email || '').toLowerCase() === target.toLowerCase()) {
          setTimeout(function () { loadClientDocs(selectedUser.email); }, 1200);
        }
        btn.disabled = false; btn.textContent = 'Send to client';
        return;
      }
      var item = adminStaged[i++];
      readB64(item.file).then(function (b64) {
        return gasUpload({ action: 'adminUpload', email: getEmail(), targetEmail: target, profileId: profileId,
          expiryDate: item.expiry, sumInsured: item.si || '', fileName: item.file.name, mimeType: item.file.type || 'application/octet-stream', fileData: b64 });
      }).then(next).catch(function (e2) {
        fieldErr(err, (e2 && e2.message) || 'Could not send.'); btn.disabled = false; btn.textContent = 'Send to client';
      });
    }
    next();
  });

  // Account-level Sum Insured save (admin sets the POC's SI, admin-gated server-side).
  $('viewAccountSISave').addEventListener('click', function () {
    if (!selectedUser) { return; }
    var si = parseInt(($('viewAccountSI').value || '').replace(/[^\d]/g, ''), 10) || 0;
    var b = this; b.disabled = true; $('viewAccountSIHint').textContent = 'Saving…';
    gasGet({ action: 'updateProfile', email: getEmail(), targetEmail: selectedUser.email, sumInsured: si })
      .then(function (r) { $('viewAccountSIHint').textContent = (r && r.status === 'success') ? '✓ Saved' : ((r && r.message) || 'Could not save.'); })
      .catch(function () { $('viewAccountSIHint').textContent = 'Could not save.'; })
      .then(function () { b.disabled = false; });
  });

  // ============================================================
  // NAV / MODALS / WIRING
  // ============================================================
  // "data-go" buttons switch views.
  document.querySelectorAll('[data-go]').forEach(function (b) {
    b.addEventListener('click', function () { showView(b.getAttribute('data-go')); });
  });

  // Slide-in drawer (Log out + Main site).
  var drawer = $('portalDrawer'), overlay = $('drawerOverlay'), menuToggle = $('menuToggle');
  function openDrawer() {
    drawer.classList.add('is-open'); overlay.classList.add('is-visible');
    menuToggle.setAttribute('aria-expanded', 'true'); drawer.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
  }
  function closeDrawer() {
    drawer.classList.remove('is-open'); overlay.classList.remove('is-visible');
    menuToggle.setAttribute('aria-expanded', 'false'); drawer.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
  }
  menuToggle.addEventListener('click', openDrawer);
  overlay.addEventListener('click', closeDrawer);
  $('menuClose').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { closeDrawer(); closeNotifCenter(); closeDocMenu(); } });

  $('navLogout').addEventListener('click', function () { closeDrawer(); logout(); });
  // Client logout now lives on the Profile tab (below "Edit details").
  $('profileLogoutBtn').addEventListener('click', logout);
  $('navAbout').addEventListener('click', function () { $('modalAbout').hidden = false; });
  document.querySelectorAll('[data-close-modal]').forEach(function (b) {
    b.addEventListener('click', function () { b.closest('.pmodal').hidden = true; });
  });
  document.querySelectorAll('.pmodal').forEach(function (m) {
    m.addEventListener('click', function (e) { if (e.target === m) { m.hidden = true; } });
  });

  // Digits-only for PIN fields.
  ['regPin', 'regPin2', 'logPin'].forEach(function (id) {
    $(id).addEventListener('input', function () { this.value = this.value.replace(/\D/g, '').slice(0, 4); });
  });
  // Digits-only (max 10) for phone fields.
  ['regPhone', 'profilePhone'].forEach(function (id) {
    $(id).addEventListener('input', function () { this.value = this.value.replace(/\D/g, '').slice(0, 10); });
  });

  // ============================================================
  // LIFE INSURANCE MODULE
  //   A store kept separate from documents/SI. Admin does CRUD; clients read-only
  //   (+ PDF export, Phase 2). #life-view holds a card dashboard (#lifeDashboard)
  //   and the admin entry form (#lifeFormPanel), toggled in place. lifeCtx tracks
  //   whose policies are shown and whether the viewer may edit.
  // ============================================================
  var lifeCtx = { account: '', canEdit: false, returnView: 'client-dashboard-view' };
  var lifePolicies = [];
  var lifeEditing = null; // policy object being edited, or null for a new one

  function liNum(v) { return Math.round(Number(String(v == null ? '' : v).replace(/[^0-9.]/g, '')) || 0); }

  function openLifeView(account, canEdit, returnView) {
    lifeCtx = { account: String(account || getEmail() || '').toLowerCase(), canEdit: !!canEdit, returnView: returnView || 'client-dashboard-view' };
    showLifeDashboard();
    $('lifeAddBtn').hidden = !canEdit;
    $('lifeAccountLabel').textContent = canEdit ? ('Client: ' + account) : '';
    showView('life-view');
    loadLifePolicies();
  }
  function showLifeDashboard() { $('lifeDashboard').hidden = false; $('lifeFormPanel').hidden = true; }

  // Life policies delivered inside the bootstrap payload (client's own POC account),
  // so the client's Life view can open instantly with no extra round-trip.
  function applyLifePolicies(data) {
    bootLife = (data && data.status === 'success') ? data : null;
  }

  function loadLifePolicies() {
    var wrap = $('lifeCards');
    // Instant paint from the bootstrap payload when a client opens their own account.
    var seeded = false;
    if (!lifeCtx.canEdit && bootLife && bootLife.policies &&
        String(bootLife.account || '').toLowerCase() === lifeCtx.account) {
      lifePolicies = bootLife.policies; renderLifeCards(); seeded = true;
    } else {
      wrap.innerHTML = ''; wrap.appendChild(el('div', 'portal-empty', 'Loading…'));
    }
    // Revalidate in the background (admin always fetches fresh; the seeded client view
    // stays put if this fails).
    gasGet({ action: 'getLifePolicies', email: getEmail(), account: lifeCtx.account })
      .then(function (data) {
        lifePolicies = (data && data.status === 'success' && data.policies) || [];
        renderLifeCards();
      })
      .catch(function () {
        if (!seeded) { wrap.innerHTML = ''; wrap.appendChild(el('div', 'portal-empty', 'Could not load life policies.')); }
      });
  }

  function lifeRow(k, v, chip) {
    var d = el('div');
    d.appendChild(el('span', 'k', k));
    d.appendChild(el('span', 'v' + (chip ? ' chip' : ''), (v == null || v === '') ? '—' : String(v)));
    return d;
  }

  function renderLifeCards() {
    var wrap = $('lifeCards'); wrap.innerHTML = '';
    if (!lifePolicies.length) {
      wrap.appendChild(el('div', 'portal-empty', lifeCtx.canEdit ? 'No life policies yet — add one with “＋ Add Policy”.' : 'No life policies on record.'));
      return;
    }
    lifePolicies.forEach(function (p) {
      var card = el('article', 'portal-life-card');
      card.appendChild(el('span', 'portal-life-badge', p.insurer || 'LIC'));
      var top = el('div', 'portal-life-card-top');
      if (lifeCtx.canEdit) {
        var b = el('button', 'portal-life-polno', p.policyNumber || '—'); b.type = 'button';
        b.addEventListener('click', function () { openLifeForm(p); });
        top.appendChild(b);
      } else {
        top.appendChild(el('span', 'portal-life-polno', p.policyNumber || '—'));
      }
      top.appendChild(el('span', 'portal-life-holder', p.groupName || p.lifeAssured || ''));
      card.appendChild(top);
      card.appendChild(el('div', 'portal-life-plan', p.plan || 'Policy'));
      var grid = el('div', 'portal-life-datagrid');
      grid.appendChild(lifeRow('Status', p.policyStatus || 'In Force'));
      grid.appendChild(lifeRow('Mode', p.mode));
      grid.appendChild(lifeRow('Fup Date', p.fupDate ? fmtDate(p.fupDate) : ''));
      grid.appendChild(lifeRow('Term', p.term));
      grid.appendChild(lifeRow('PPT', p.ppt));
      grid.appendChild(lifeRow('Sum Assured', p.sumAssured ? inr(p.sumAssured) : ''));
      grid.appendChild(lifeRow('Insurer', p.insurer || 'LIC'));
      grid.appendChild(lifeRow('Gr. Code', p.groupCode));
      grid.appendChild(lifeRow('Comm. Date', p.commencementDate ? fmtDate(p.commencementDate) : ''));
      grid.appendChild(lifeRow('GST', (p.gst != null && p.gst !== '') ? inr(p.gst) : '₹0', true));
      grid.appendChild(lifeRow('Premium', p.totalInstallmentPremium ? inr(p.totalInstallmentPremium) : (p.installmentPremium ? inr(p.installmentPremium) : ''), true));
      card.appendChild(grid);
      if (p.nomineeName) {
        card.appendChild(el('div', 'portal-life-nominee', 'Nominee: ' + p.nomineeName + (p.nomineeRelationship ? ' (' + p.nomineeRelationship + ')' : '')));
      }
      wrap.appendChild(card);
    });
  }

  function openLifeForm(p) {
    lifeEditing = p || null;
    var isEdit = !!p;
    $('lifeFormTitle').textContent = isEdit ? 'Edit Policy' : 'New Policy';
    $('lifeDeleteBtn').hidden = !isEdit;
    $('lifeSaveBtn').textContent = isEdit ? 'Update' : 'Save';
    $('lifeFormErr').hidden = true;

    // Life-Assured suggestions: existing names on this account + (own account) family.
    var names = {};
    lifePolicies.forEach(function (x) { if (x.lifeAssured) { names[x.lifeAssured] = 1; } });
    if (lifeCtx.account === String(family.pocEmail || '').toLowerCase()) {
      if (family.pocName) { names[family.pocName] = 1; }
      (family.profiles || []).forEach(function (m) { if (m.name) { names[m.name] = 1; } });
    }
    var dl = $('liAssuredList'); dl.innerHTML = '';
    Object.keys(names).forEach(function (n) { var o = document.createElement('option'); o.value = n; dl.appendChild(o); });

    var g = function (id, v) { $(id).value = (v == null) ? '' : v; };
    g('liGroupName', p && p.groupName); g('liLifeAssured', p && p.lifeAssured);
    g('liDob', p && p.dob); g('liAge', p && p.ageNbd); $('liGender').value = (p && p.gender) || '';
    $('liInsurer').value = (p && p.insurer) || 'LIC';
    $('liStatus').value = (p && p.policyStatus) || 'In Force';
    g('liPolicyNumber', p && p.policyNumber); g('liPlan', p && p.plan);
    g('liCommDate', p && p.commencementDate); g('liTerm', p && p.term); g('liCompDate', p && p.completionDate);
    g('liPpt', p && p.ppt); g('liFup', p && p.fupDate);
    $('liMode').value = (p && p.mode) || 'Yearly'; $('liExtraClass').value = (p && p.extraClass) || 'None';
    g('liRate', p && p.rate);
    g('liSumAssured', p && p.sumAssured); g('liBasicPrem', p && p.basicYearlyPremium);
    g('liInstPrem', p && p.installmentPremium); g('liGst', p && p.gst);
    $('liNomType').value = (p && p.nomineeType) || ''; g('liNomName', p && p.nomineeName); g('liNomRel', p && p.nomineeRelationship);
    renderRiders((p && p.riders) || []);
    recalcLife();
    $('lifeDashboard').hidden = true; $('lifeFormPanel').hidden = false;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function renderRiders(riders) {
    var wrap = $('liRiders'); wrap.innerHTML = '';
    riders.forEach(function (r) { wrap.appendChild(riderRow(r)); });
  }
  function riderRow(r) {
    r = r || {};
    var row = el('div', 'portal-life-rider');
    var chk = document.createElement('input'); chk.type = 'checkbox'; chk.className = 'li-rd-active'; chk.checked = r.active !== false;
    chk.addEventListener('change', recalcLife); row.appendChild(chk);
    function inp(cls, val, ph, calc) {
      var i = document.createElement('input'); i.className = 'f ' + cls; i.value = (val == null) ? '' : val; if (ph) { i.placeholder = ph; }
      if (calc) { i.addEventListener('input', recalcLife); }
      return i;
    }
    row.appendChild(inp('li-rd-desc', r.description, 'Rider'));
    row.appendChild(inp('li-rd-sum', r.sum, 'Sum'));
    row.appendChild(inp('li-rd-term', r.term, 'Term'));
    row.appendChild(inp('li-rd-ppt', r.ppt, 'PPT'));
    row.appendChild(inp('li-rd-prem', r.premium, 'Premium', true));
    var rm = el('button', 'portal-life-rider-rm', '×'); rm.type = 'button';
    rm.addEventListener('click', function () { row.remove(); recalcLife(); });
    row.appendChild(rm);
    return row;
  }
  function collectRiders() {
    return Array.prototype.map.call($('liRiders').querySelectorAll('.portal-life-rider'), function (row) {
      return {
        active: row.querySelector('.li-rd-active').checked,
        description: row.querySelector('.li-rd-desc').value.trim(),
        sum: liNum(row.querySelector('.li-rd-sum').value),
        term: row.querySelector('.li-rd-term').value.trim(),
        ppt: row.querySelector('.li-rd-ppt').value.trim(),
        premium: liNum(row.querySelector('.li-rd-prem').value)
      };
    }).filter(function (r) { return r.description || r.sum || r.premium; });
  }

  // Auto-calc: Completion Date = Commencement + Term years; Total Rider Premium =
  // Σ active riders; Total Installment Premium = Installment + GST.
  function recalcLife() {
    var comm = $('liCommDate').value, term = parseInt($('liTerm').value, 10);
    if (comm && term > 0) {
      var dt = new Date(comm);
      if (!isNaN(dt.getTime())) { dt.setFullYear(dt.getFullYear() + term); $('liCompDate').value = dt.toISOString().slice(0, 10); }
    } else { $('liCompDate').value = ''; }
    var rp = 0;
    Array.prototype.forEach.call($('liRiders').querySelectorAll('.portal-life-rider'), function (row) {
      if (row.querySelector('.li-rd-active').checked) { rp += liNum(row.querySelector('.li-rd-prem').value); }
    });
    $('liRiderPrem').value = rp;
    $('liTotalPrem').value = liNum($('liInstPrem').value) + liNum($('liGst').value);
  }

  function collectLifePolicy() {
    var v = function (id) { return $(id).value.trim(); };
    return {
      lifePolicyId: (lifeEditing && lifeEditing.lifePolicyId) || '',
      insurer: $('liInsurer').value, policyStatus: $('liStatus').value, groupName: v('liGroupName'),
      // Group Code and PAN Registered inputs were removed from the form; preserve any
      // existing values on the edited policy (Group Code still feeds the PDF export).
      groupCode: (lifeEditing && lifeEditing.groupCode) || '',
      lifeAssured: v('liLifeAssured'), dob: $('liDob').value, ageNbd: v('liAge'), gender: $('liGender').value,
      panRegistered: !!(lifeEditing && lifeEditing.panRegistered),
      policyNumber: v('liPolicyNumber'), plan: v('liPlan'), commencementDate: $('liCommDate').value,
      completionDate: $('liCompDate').value, term: v('liTerm'), ppt: v('liPpt'), fupDate: $('liFup').value,
      mode: $('liMode').value, extraClass: $('liExtraClass').value, rate: v('liRate'),
      sumAssured: liNum($('liSumAssured').value), basicYearlyPremium: liNum($('liBasicPrem').value),
      totalRiderPremium: liNum($('liRiderPrem').value), installmentPremium: liNum($('liInstPrem').value),
      gst: liNum($('liGst').value), totalInstallmentPremium: liNum($('liTotalPrem').value),
      riders: collectRiders(),
      nomineeType: $('liNomType').value, nomineeName: v('liNomName'), nomineeRelationship: v('liNomRel')
    };
  }

  function saveLifeForm() {
    var err = $('lifeFormErr'); err.hidden = true;
    var policy = collectLifePolicy();
    if (!policy.policyNumber) { return fieldErr(err, 'Please enter a policy number.'); }
    if (!policy.groupName) { return fieldErr(err, 'Please enter the group / policyholder name.'); }
    var btn = $('lifeSaveBtn'); btn.disabled = true; var was = btn.textContent; btn.textContent = 'Saving…';
    // Policy JSON can be large-ish → no-cors POST (opaque); re-read the list after.
    gasUpload({ action: 'saveLifePolicy', email: getEmail(), account: lifeCtx.account, lifePolicyId: policy.lifePolicyId, policy: JSON.stringify(policy) })
      .then(function () {
        status('ok', 'Policy saved.'); showLifeDashboard();
        setTimeout(loadLifePolicies, 900);
      })
      .catch(function () { fieldErr(err, 'Could not save. Please try again.'); })
      .then(function () { btn.disabled = false; btn.textContent = was; });
  }

  function deleteLifeAction() {
    if (!lifeEditing || !lifeEditing.lifePolicyId) { showLifeDashboard(); return; }
    if (!window.confirm('Delete this life policy? This cannot be undone.')) { return; }
    var btn = $('lifeDeleteBtn'); btn.disabled = true; btn.textContent = 'Deleting…';
    gasGet({ action: 'deleteLifePolicy', email: getEmail(), lifePolicyId: lifeEditing.lifePolicyId })
      .then(function (r) {
        if (r && r.status === 'success') { status('ok', 'Policy deleted.'); showLifeDashboard(); loadLifePolicies(); }
        else { status('err', (r && r.message) || 'Could not delete.'); }
      })
      .catch(function () { status('err', 'Could not delete.'); })
      .then(function () { btn.disabled = false; btn.textContent = 'Delete'; });
  }

  // ---- Comprehensive Insurance Chart (client-side PDF) ----
  var LIFE_AGENT = {
    mobile: '9769517676',
    email: 'admin@insureitwithkevin.in'
  };
  function chartDate(v) {
    var d = v ? new Date(v) : null;
    if (!d || isNaN(d.getTime())) { return v || ''; }
    return ('0' + d.getDate()).slice(-2) + '/' + ('0' + (d.getMonth() + 1)).slice(-2) + '/' + String(d.getFullYear()).slice(-2);
  }
  function modeAbbr(m) {
    m = String(m || '').toLowerCase();
    if (m.indexOf('year') >= 0) { return 'Yly.'; }
    if (m.indexOf('half') >= 0) { return 'Hly.'; }
    if (m.indexOf('quart') >= 0) { return 'Qly.'; }
    if (m.indexOf('month') >= 0) { return 'Mly.'; }
    if (m.indexOf('single') >= 0) { return 'Sgl.'; }
    return m ? m.slice(0, 3) : '';
  }
  function planNumber(plan) { var mt = String(plan || '').match(/^\s*(\d+)/); return mt ? mt[1] : ''; }
  function planName(plan) { return String(plan || '').replace(/^\s*\d+\s*[-–—]\s*/, '').trim() || String(plan || ''); }
  function inLakh(n) { return Number(n || 0).toLocaleString('en-IN'); }

  function groupByLifeAssured(policies) {
    var map = {}, order = [];
    policies.forEach(function (p) {
      var key = (p.lifeAssured || p.groupName || 'Others').trim() || 'Others';
      if (!map[key]) { map[key] = []; order.push(key); }
      map[key].push(p);
    });
    return order.map(function (k) { return { name: k, policies: map[k] }; });
  }
  // Best-available account name + phone for the chart's centered meta (client uses
  // their own profile/family; admin uses the client they're viewing).
  function chartAccountMeta() {
    var name, phone = '';
    if (lifeCtx.canEdit && selectedUser) {
      name = ((selectedUser.firstName || '') + ' ' + (selectedUser.lastName || '')).trim() || selectedUser.email;
      phone = selectedUser.phone || '';
    } else {
      name = family.pocName || ((profile.firstName || '') + ' ' + (profile.lastName || '')).trim() || getName();
      phone = profile.phone || '';
    }
    return { name: String(name || 'Account').toUpperCase(), phone: phone };
  }

  function exportLifeChart() {
    if (!window.jspdf || !window.jspdf.jsPDF) { status('err', 'PDF tools are still loading — please try again in a moment.'); return; }
    if (!lifePolicies.length) { status('err', 'There are no life policies to export.'); return; }
    var jsPDF = window.jspdf.jsPDF;
    var doc = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
    if (typeof doc.autoTable !== 'function') { status('err', 'PDF table plugin failed to load — please refresh.'); return; }
    var W = doc.internal.pageSize.getWidth(), M = 32;

    // Agent logo (top-left) — reuse the website logo already loaded in the portal
    // header (a base64 data URL <img>), so there's a single source of truth.
    var ay = M + 6;
    var logoEl = document.querySelector('.portal-brand img');
    if (logoEl && logoEl.src) {
      var logoW = 54, logoH = logoW * 435 / 572; // logo is 572×435
      try { doc.addImage(logoEl.src, 'PNG', M, M - 6, logoW, logoH); ay = M - 6 + logoH + 12; } catch (e) { ay = M + 6; }
    }
    // Agent contact (below the logo).
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(60);
    doc.text('Mob: ' + LIFE_AGENT.mobile, M, ay); ay += 12;
    doc.text('Mail ID: ' + LIFE_AGENT.email, M, ay);

    // Title band.
    var bandY = M + 78;
    doc.setFillColor(238, 227, 198); doc.rect(M, bandY, W - 2 * M, 24, 'F');
    doc.setFont('helvetica', 'bold'); doc.setFontSize(14); doc.setTextColor(20);
    doc.text('Comprehensive Insurance Chart', M + 8, bandY + 16);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
    doc.text('As on  ' + chartDate(new Date()), W - M - 8, bandY + 16, { align: 'right' });

    // Account meta (centered).
    var meta = chartAccountMeta();
    var groupCode = '';
    for (var gi = 0; gi < lifePolicies.length; gi++) { if (lifePolicies[gi].groupCode) { groupCode = lifePolicies[gi].groupCode; break; } }
    var cy = bandY + 44;
    doc.setFont('helvetica', 'bold'); doc.setFontSize(13); doc.setTextColor(20);
    doc.text(meta.name + ' and Family' + (groupCode ? '   [ ' + groupCode + ' ]' : ''), W / 2, cy, { align: 'center' }); cy += 16;
    if (meta.phone) {
      doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(70);
      doc.text('Mobile : ' + meta.phone, W / 2, cy, { align: 'center' }); cy += 12;
    }

    // Table grouped by Life Assured; extra active riders get their own rows.
    var COLN = 10;
    var head = [['Sr', 'Policy No.', 'Com. Date', 'Pl/Tm/PT', 'Plan Name', 'Sum Assured', 'Premium', 'Md', 'Nominee', 'Accidental Riskcover']];
    var bodyRows = [], sr = 1;
    groupByLifeAssured(lifePolicies).forEach(function (grp) {
      bodyRows.push([{ content: grp.name, colSpan: COLN, styles: { fontStyle: 'bold', halign: 'center', fillColor: [235, 240, 238], textColor: 20 } }]);
      grp.policies.forEach(function (p) {
        var riders = (p.riders || []).filter(function (r) { return r.active !== false && (r.description || r.sum); });
        var pltmpt = [planNumber(p.plan), p.term, p.ppt].filter(function (x) { return x !== '' && x != null; }).join('/');
        var prem = p.totalInstallmentPremium || p.installmentPremium;
        bodyRows.push([
          String(sr++), p.policyNumber || '', chartDate(p.commencementDate), pltmpt, planName(p.plan),
          p.sumAssured ? inLakh(p.sumAssured) : '', prem ? inLakh(prem) : '', modeAbbr(p.mode),
          p.nomineeName || '', (riders[0] && riders[0].sum) ? inLakh(riders[0].sum) : ''
        ]);
        riders.slice(1).forEach(function (r) {
          bodyRows.push(['', '', '', '', r.description || '', '', r.premium ? inLakh(r.premium) : '', '', '', r.sum ? inLakh(r.sum) : '']);
        });
      });
    });

    doc.autoTable({
      head: head, body: bodyRows, startY: cy + 8, margin: { left: M, right: M },
      styles: { fontSize: 8, cellPadding: 3, overflow: 'linebreak' },
      headStyles: { fillColor: [23, 105, 74], textColor: 255, fontStyle: 'bold', halign: 'center' },
      columnStyles: { 0: { halign: 'center', cellWidth: 24 }, 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'center' }, 9: { halign: 'right' } },
      theme: 'grid'
    });

    doc.save('Comprehensive-Insurance-Chart' + (groupCode ? '-' + groupCode : '') + '.pdf');
  }

  // ---- Life module wiring ----
  $('lifeEntryCard').addEventListener('click', function () { openLifeView(family.pocEmail || getEmail(), false, 'client-dashboard-view'); });
  $('adminLifeBtn').addEventListener('click', function () { if (selectedUser) { openLifeView(selectedUser.email, true, 'admin-dashboard-view'); } });
  $('lifeBack').addEventListener('click', function () { showView(lifeCtx.returnView); });
  $('lifeAddBtn').addEventListener('click', function () { openLifeForm(null); });
  $('lifeFormBack').addEventListener('click', showLifeDashboard);
  $('lifeSaveBtn').addEventListener('click', saveLifeForm);
  $('lifeDeleteBtn').addEventListener('click', deleteLifeAction);
  $('liAddRider').addEventListener('click', function () { $('liRiders').appendChild(riderRow({})); });
  // Populate the searchable Plan datalist from the LIC master list (js/lic-plans.js).
  (function () {
    var dl = $('liPlanList');
    if (dl && window.LIC_PLANS && !dl.childElementCount) {
      var frag = document.createDocumentFragment();
      window.LIC_PLANS.forEach(function (p) { var o = document.createElement('option'); o.value = p; frag.appendChild(o); });
      dl.appendChild(frag);
    }
  })();
  ['liCommDate', 'liTerm', 'liInstPrem', 'liGst'].forEach(function (id) { $(id).addEventListener('input', recalcLife); });
  $('lifeExportBtn').addEventListener('click', exportLifeChart);

  // Go.
  route();
})();
