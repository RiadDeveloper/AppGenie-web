// AppGenie Drive sync layer.
//
// Plain JS module (no build step) + a thin GWT JSNI bridge in DriveSync.java.
// Why plain JS instead of all-JSNI inside GWT:
//   1. The Google client ID arrives after the GWT compile. With config.js
//      loaded at runtime, the ID can be pasted into the deployed site with
//      no recompile. A value baked into GWT output could not.
//   2. GIS + Drive REST + IndexedDB logic stays readable and checkable with
//      `node --check`; JSNI string bodies are neither.
//   3. The rest of local mode already talks to JS (JSZip, downloads), so a
//      window.AppGenieDrive global fits the existing shape.
//
// Model (from drive-oauth-research.md):
//   - Scope drive.appdata only at login (non-sensitive, no verification,
//     app must be Published). drive.file is requested incrementally, only
//     when the user exports a project to their visible Drive.
//   - GIS token model: access token ~1h, NO refresh token. On expiry we
//     keep autosaving to IndexedDB and show a Reconnect button; one click
//     with prompt:'' usually restores the token without a dialog.
//   - Canonical copy: <projectName>.aia in appDataFolder, with
//     appProperties.updatedAt (epoch ms) as the sync clock.
//   - Local cache: IndexedDB, same shape. Conflict rule: last-write-wins
//     on updatedAt. A dirty local copy newer than Drive wins and uploads;
//     a newer Drive copy wins and replaces the cache.
//   - The access token is NEVER sent anywhere except googleapis.com.
//     In particular it must never go to the APK build server.
(function () {
  'use strict';

  var config = window.AppGenieConfig || {};
  // The OAuth client ID is baked into the bundle in encoded pieces, not
  // kept as plain text in a config file anyone can read off the site.
  var CLIENT_ID = (function () {
    var parts = ['bW9jLnRuZXRub2Ny', 'ZXN1ZWxnb29nLnNw', 'cGEuMjlqdWcwcDN1',
      'MXI2MXJqNGllNnNq', 'M3I0dHFzc25jaTQt', 'NjExMjU4MzUzODI0'];
    try {
      return atob(parts.join('')).split('').reverse().join('');
    } catch (e) { return ''; }
  })();
  var DEBOUNCE_MS = config.AUTOSAVE_DEBOUNCE_MS || 5000;
  var MAX_WAIT_MS = config.AUTOSAVE_MAX_WAIT_MS || 30000;
  var SCOPE_APPDATA = 'https://www.googleapis.com/auth/drive.appdata';
  var SCOPE_FILE = 'https://www.googleapis.com/auth/drive.file';
  var DRIVE_API = 'https://www.googleapis.com/drive/v3';
  var DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  var TOKEN_KEY = 'appgenie.drive.token';
  var EXPIRY_SKEW_MS = 60000; // treat token as dead 1 min early

  // ---- state -------------------------------------------------------------
  // unconfigured | disconnected | connecting | connected | expired |
  // syncing | error
  var state = CLIENT_ID ? 'disconnected' : 'unconfigured';
  var stateDetail = '';
  var listeners = [];
  var tokenClient = null;
  var accessToken = null;
  var tokenExpiresAt = 0;
  var grantedScopes = '';
  var pendingTokenRequest = null; // {resolve, reject, wantFileScope}

  function setState(next, detail) {
    state = next;
    stateDetail = detail || '';
    renderButton();
    listeners.slice().forEach(function (fn) {
      try { fn(state, stateDetail); } catch (e) { /* listener bug, ignore */ }
    });
  }

  function onStateChange(fn) {
    listeners.push(fn);
    fn(state, stateDetail);
    return function () {
      listeners = listeners.filter(function (f) { return f !== fn; });
    };
  }

  // ---- token storage (session only; never localStorage) ------------------
  function saveToken() {
    try {
      sessionStorage.setItem(TOKEN_KEY, JSON.stringify({
        accessToken: accessToken,
        expiresAt: tokenExpiresAt,
        scopes: grantedScopes
      }));
    } catch (e) { /* private mode etc. — memory copy still works */ }
  }

  function restoreToken() {
    try {
      var raw = sessionStorage.getItem(TOKEN_KEY);
      if (!raw) return;
      var saved = JSON.parse(raw);
      if (saved.expiresAt > Date.now() + EXPIRY_SKEW_MS) {
        accessToken = saved.accessToken;
        tokenExpiresAt = saved.expiresAt;
        grantedScopes = saved.scopes || '';
        setState('connected');
      }
    } catch (e) { /* corrupted entry; stay disconnected */ }
  }

  function tokenValid() {
    return !!accessToken && Date.now() < tokenExpiresAt - EXPIRY_SKEW_MS;
  }

  function expireToken() {
    accessToken = null;
    tokenExpiresAt = 0;
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) {}
    setState('expired', 'Google Drive session expired. Your work is saved ' +
      'in this browser; reconnect to sync it to Drive.');
  }

  // ---- GIS ---------------------------------------------------------------
  var gisLoading = null;
  function loadGis() {
    if (window.google && window.google.accounts) return Promise.resolve();
    if (gisLoading) return gisLoading;
    gisLoading = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = resolve;
      s.onerror = function () {
        gisLoading = null;
        reject(new Error('Could not load Google sign-in script. ' +
          'Check the internet connection and try again.'));
      };
      document.head.appendChild(s);
    });
    return gisLoading;
  }

  function ensureTokenClient() {
    if (tokenClient) return tokenClient;
    tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: SCOPE_APPDATA,
      callback: function (response) {
        var pending = pendingTokenRequest;
        pendingTokenRequest = null;
        if (!pending) return;
        if (response.error) {
          setState(accessToken ? 'expired' : 'disconnected',
            'Google sign-in was not completed (' + response.error + ').');
          pending.reject(new Error(response.error));
          return;
        }
        // Granular consent: the user may untick a scope. Verify what we
        // actually got before claiming Drive access.
        var granted = window.google.accounts.oauth2
          .hasGrantedAllScopes(response, SCOPE_APPDATA);
        if (!granted) {
          setState('disconnected',
            'Drive access was not granted, so projects cannot sync. ' +
            'Connect again and allow access to the app folder.');
          pending.reject(new Error('drive.appdata scope not granted'));
          return;
        }
        accessToken = response.access_token;
        tokenExpiresAt = Date.now() + (response.expires_in || 3600) * 1000;
        grantedScopes = response.scope || SCOPE_APPDATA;
        saveToken();
        setState('connected');
        pending.resolve(accessToken);
        flushDirty(); // anything saved locally while offline goes up now
      },
      error_callback: function (err) {
        var pending = pendingTokenRequest;
        pendingTokenRequest = null;
        // Phone browsers block the popup when it does not open straight
        // from the tap. Say exactly what to do, and make the next tap
        // show the account chooser so it cannot fail silently.
        nextPrompt = 'select_account';
        var blocked = err && err.type === 'popup_failed_to_open';
        setState(accessToken ? 'expired' : 'disconnected', blocked
          ? 'The Google sign-in window did not open. Allow pop-ups ' +
            'for this site in your browser settings, then tap ' +
            '"Sign in with Google" again.'
          : 'Google sign-in was closed before finishing. ' +
            'Tap "Sign in with Google" again to continue.');
        if (pending) pending.reject(new Error(
          (err && err.type) || 'sign-in popup error'));
      }
    });
    return tokenClient;
  }

  // ---- redirect sign-in (every device) -----------------------------------
  // Browsers keep blocking the GIS popup (phones especially, and touch
  // detection misses desktop-mode phones), so the button always
  // navigates this same tab to Google and Google sends the user
  // straight back here with the access token in the URL fragment. No
  // popup, nothing for the browser to block. The popup below is only a
  // fallback for plain-http local development, where Google accepts
  // no https redirect URI.
  var STATE_KEY = 'appgenie.drive.oauthState';

  function redirectUri() {
    var path = window.location.pathname.replace(/index\.html$/, '');
    if (path.charAt(path.length - 1) !== '/') path += '/';
    return window.location.origin + path;
  }

  function buildAuthUrl() {
    var stateValue = Math.random().toString(36).slice(2) +
      Math.random().toString(36).slice(2);
    try { sessionStorage.setItem(STATE_KEY, stateValue); } catch (e) {}
    var params = [
      'client_id=' + encodeURIComponent(CLIENT_ID),
      'redirect_uri=' + encodeURIComponent(redirectUri()),
      'response_type=token',
      'scope=' + encodeURIComponent(SCOPE_APPDATA + ' ' + SCOPE_FILE),
      'include_granted_scopes=true',
      'prompt=select_account',
      'state=' + encodeURIComponent(stateValue)
    ];
    return 'https://accounts.google.com/o/oauth2/v2/auth?' +
      params.join('&');
  }

  function connectByRedirect() {
    setState('connecting');
    window.location.assign(buildAuthUrl());
    // The page is leaving; this promise never settles here. On return,
    // handleRedirectFragment() picks the token up.
    return new Promise(function () {});
  }

  // On return from Google the fragment looks like
  // #access_token=...&token_type=Bearer&expires_in=3599&scope=...&state=...
  // (or #error=...). Take the token, then wipe the fragment from the
  // address bar so it never sits in history or gets shared by accident.
  function handleRedirectFragment() {
    var hash = window.location.hash || '';
    if (hash.indexOf('access_token=') === -1 &&
        hash.indexOf('error=') === -1) return false;
    var params = {};
    hash.slice(1).split('&').forEach(function (pair) {
      var i = pair.indexOf('=');
      if (i > 0) {
        params[decodeURIComponent(pair.slice(0, i))] =
          decodeURIComponent(pair.slice(i + 1).replace(/\+/g, ' '));
      }
    });
    try {
      window.history.replaceState(null, '',
        window.location.pathname + window.location.search);
    } catch (e) { window.location.hash = ''; }
    var expectedState = null;
    try {
      expectedState = sessionStorage.getItem(STATE_KEY);
      sessionStorage.removeItem(STATE_KEY);
    } catch (e) {}
    if (params.error) {
      setState('disconnected', 'Google sign-in was not completed (' +
        params.error + '). Tap "Sign in with Google" to try again.');
      return true;
    }
    if (expectedState && params.state !== expectedState) {
      setState('disconnected', 'Google sign-in could not be verified. ' +
        'Tap "Sign in with Google" to try again.');
      return true;
    }
    if (!params.access_token) return false;
    var scopes = params.scope || '';
    if (scopes && scopes.indexOf(SCOPE_APPDATA) === -1) {
      setState('disconnected',
        'Drive access was not granted, so projects cannot sync. ' +
        'Sign in again and allow access to the app folder.');
      return true;
    }
    accessToken = params.access_token;
    tokenExpiresAt = Date.now() +
      (Number(params.expires_in) || 3600) * 1000;
    grantedScopes = scopes || (SCOPE_APPDATA + ' ' + SCOPE_FILE);
    saveToken();
    setState('connected');
    return true;
  }

  // Must be called from a user gesture (button click) — GIS popup rules.
  // prompt:'' skips account chooser/consent when already granted, which is
  // what makes Reconnect a single click most of the time. After a blocked
  // or closed popup the next tap uses select_account instead.
  var nextPrompt = '';
  function connect() {
    if (!CLIENT_ID) {
      return Promise.reject(new Error(
        'Google Drive is not configured yet (no client ID).'));
    }
    if (tokenValid()) return Promise.resolve(accessToken);
    // Every device: same-tab redirect, no popup to block and no touch
    // detection to miss. Only over https, since Google only accepts
    // registered https redirect URIs here; plain-http localhost falls
    // through to the popup fallback below.
    if (window.location.protocol === 'https:') {
      return connectByRedirect();
    }
    // Phone Chrome only allows the popup when it opens synchronously
    // inside the tap. Loading the GIS script after the tap (the old
    // flow) loses that gesture and the popup is silently blocked, so
    // the script is preloaded at page load and the request is made
    // right here, with no await in between.
    if (window.google && window.google.accounts) {
      setState('connecting');
      return new Promise(function (resolve, reject) {
        pendingTokenRequest = { resolve: resolve, reject: reject };
        try {
          var prompt = nextPrompt;
          nextPrompt = '';
          ensureTokenClient().requestAccessToken({ prompt: prompt });
        } catch (e) {
          pendingTokenRequest = null;
          setState('disconnected',
            'Google sign-in could not start (' + e.message + '). ' +
            'Tap "Sign in with Google" again.');
          reject(e);
        }
      });
    }
    // GIS not loaded yet (slow network): load it now and ask for one
    // more tap, which will then open the popup inside the gesture.
    setState('connecting');
    return loadGis().then(function () {
      setState('disconnected',
        'Google sign-in is ready. Tap "Sign in with Google" again.');
      throw new Error('gis just loaded, tap again');
    }).catch(function (e) {
      if (state === 'connecting') setState('disconnected', e.message);
      throw e;
    });
  }

  function disconnect() {
    if (accessToken && window.google && window.google.accounts) {
      window.google.accounts.oauth2.revoke(accessToken, function () {});
    }
    accessToken = null;
    tokenExpiresAt = 0;
    grantedScopes = '';
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) {}
    setState(CLIENT_ID ? 'disconnected' : 'unconfigured');
  }

  // ---- Drive REST ----------------------------------------------------------
  function driveFetch(url, options) {
    if (!tokenValid()) {
      expireToken();
      return Promise.reject(new Error('not connected to Google Drive'));
    }
    options = options || {};
    options.headers = options.headers || {};
    options.headers.Authorization = 'Bearer ' + accessToken;
    return fetch(url, options).then(function (resp) {
      if (resp.status === 401) {
        expireToken();
        throw new Error('Google Drive session expired');
      }
      if (!resp.ok) {
        return resp.text().then(function (body) {
          var reason = '';
          try {
            reason = JSON.parse(body).error.errors[0].reason || '';
          } catch (e) { /* non-JSON error body */ }
          if (reason === 'storageQuotaExceeded') {
            throw new Error('Your Google Drive storage is full, so the ' +
              'project could not be saved there. Free up space or export ' +
              'the project file to keep it safe.');
          }
          throw new Error('Drive request failed (' + resp.status +
            (reason ? ', ' + reason : '') + ')');
        });
      }
      return resp;
    });
  }

  function fileNameFor(projectName) { return projectName + '.aia'; }

  function listProjects() {
    var q = encodeURIComponent("name contains '.aia' and trashed = false");
    var fields = encodeURIComponent(
      'files(id,name,modifiedTime,appProperties,size)');
    return driveFetch(DRIVE_API + '/files?spaces=appDataFolder&q=' + q +
        '&fields=' + fields + '&pageSize=1000')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        return (data.files || [])
          .filter(function (f) { return /\.aia$/.test(f.name); })
          .map(function (f) {
            return {
              name: f.name.replace(/\.aia$/, ''),
              driveFileId: f.id,
              updatedAt: Number((f.appProperties || {}).updatedAt) ||
                Date.parse(f.modifiedTime) || 0,
              size: Number(f.size) || 0
            };
          });
      });
  }

  function findFile(projectName) {
    return listProjects().then(function (list) {
      for (var i = 0; i < list.length; i++) {
        if (list[i].name === projectName) return list[i];
      }
      return null;
    });
  }

  function base64ToBytes(base64) {
    var binary = atob(base64);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function bytesToBase64(buffer) {
    var bytes = new Uint8Array(buffer);
    var out = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(out);
  }

  // Multipart upload: metadata part + .aia bytes. Creates in appDataFolder
  // when driveFileId is null, otherwise patches the existing file.
  function uploadProject(projectName, base64, updatedAt, driveFileId) {
    var boundary = 'appgenie-' + Math.random().toString(36).slice(2);
    var metadata = {
      name: fileNameFor(projectName),
      mimeType: 'application/octet-stream',
      appProperties: { updatedAt: String(updatedAt) }
    };
    if (!driveFileId) metadata.parents = ['appDataFolder'];
    var head = '--' + boundary + '\r\n' +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(metadata) + '\r\n' +
      '--' + boundary + '\r\n' +
      'Content-Type: application/octet-stream\r\n\r\n';
    var tail = '\r\n--' + boundary + '--';
    var body = new Blob([head, base64ToBytes(base64), tail]);
    var url = DRIVE_UPLOAD + '/files' +
      (driveFileId ? '/' + encodeURIComponent(driveFileId) : '') +
      '?uploadType=multipart&fields=id,name,appProperties,modifiedTime';
    return driveFetch(url, {
      method: driveFileId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
      body: body
    }).then(function (r) { return r.json(); });
  }

  function downloadProject(driveFileId) {
    return driveFetch(DRIVE_API + '/files/' +
        encodeURIComponent(driveFileId) + '?alt=media')
      .then(function (r) { return r.arrayBuffer(); })
      .then(bytesToBase64);
  }

  function deleteFromDrive(driveFileId) {
    // appDataFolder files cannot be trashed, only permanently deleted.
    return driveFetch(DRIVE_API + '/files/' + encodeURIComponent(driveFileId),
      { method: 'DELETE' }).then(function () { return true; });
  }

  // ---- IndexedDB local cache ---------------------------------------------
  // One record per project: {name, base64, updatedAt, driveFileId, dirty}.
  // This cache is what keeps work safe while the token is expired or the
  // network is down; Drive catches up on reconnect.
  var DB_NAME = 'appgenie-drive-cache';
  var dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        req.result.createObjectStore('projects', { keyPath: 'name' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbPromise;
  }

  function idb(mode, run) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction('projects', mode);
        var req = run(tx.objectStore('projects'));
        tx.oncomplete = function () { resolve(req && req.result); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
    });
  }

  function cacheGet(name) {
    return idb('readonly', function (s) { return s.get(name); })
      .then(function (rec) { return rec || null; });
  }
  function cachePut(rec) {
    return idb('readwrite', function (s) { return s.put(rec); })
      .then(function () { return rec; });
  }
  function cacheDelete(name) {
    return idb('readwrite', function (s) { return s.delete(name); });
  }
  function cacheAll() {
    return idb('readonly', function (s) { return s.getAll(); })
      .then(function (recs) { return recs || []; });
  }

  // ---- sync core -----------------------------------------------------------
  // Serial queue so two autosaves never race the same Drive file.
  var queue = Promise.resolve();
  function enqueue(job) {
    var run = queue.then(job, job);
    queue = run.then(function () {}, function () {});
    return run;
  }

  // Save one project: cache first (always succeeds offline), then upload
  // if connected. Last-write-wins: if Drive somehow has a newer copy than
  // the one being saved, the newer Drive copy is kept and returned instead
  // of being overwritten.
  function saveProject(projectName, base64, updatedAt) {
    updatedAt = updatedAt || Date.now();
    return enqueue(function () {
      return cacheGet(projectName).then(function (cached) {
        var rec = {
          name: projectName,
          base64: base64,
          updatedAt: updatedAt,
          driveFileId: cached ? cached.driveFileId : null,
          dirty: true
        };
        return cachePut(rec).then(function () {
          if (!tokenValid()) return { saved: 'local', updatedAt: updatedAt };
          return findFile(projectName).then(function (remote) {
            if (remote && remote.updatedAt > updatedAt) {
              // Someone (another tab/device) saved later. Keep theirs.
              return downloadProject(remote.driveFileId)
                .then(function (remoteBase64) {
                  return cachePut({
                    name: projectName, base64: remoteBase64,
                    updatedAt: remote.updatedAt,
                    driveFileId: remote.driveFileId, dirty: false
                  });
                })
                .then(function () {
                  return { saved: 'drive-newer', updatedAt: remote.updatedAt };
                });
            }
            var fileId = remote ? remote.driveFileId : rec.driveFileId;
            return uploadProject(projectName, base64, updatedAt, fileId)
              .then(function (file) {
                rec.driveFileId = file.id;
                rec.dirty = false;
                return cachePut(rec);
              })
              .then(function () {
                return { saved: 'drive', updatedAt: updatedAt };
              });
          });
        });
      });
    });
  }

  // Load one project: newest of (cache, Drive) wins; cache is refreshed
  // when Drive is newer. Works offline from cache alone.
  function loadProject(projectName) {
    return enqueue(function () {
      return cacheGet(projectName).then(function (cached) {
        if (!tokenValid()) {
          if (cached) return cached;
          throw new Error('Project is not in this browser and Google ' +
            'Drive is not connected.');
        }
        return findFile(projectName).then(function (remote) {
          if (!remote) {
            if (cached) return cached;
            throw new Error('Project not found in Google Drive.');
          }
          if (cached && cached.updatedAt >= remote.updatedAt) {
            return cached;
          }
          return downloadProject(remote.driveFileId)
            .then(function (base64) {
              return cachePut({
                name: projectName, base64: base64,
                updatedAt: remote.updatedAt,
                driveFileId: remote.driveFileId, dirty: false
              });
            });
        });
      });
    });
  }

  function deleteProject(projectName) {
    return enqueue(function () {
      return cacheGet(projectName).then(function (cached) {
        var done = cacheDelete(projectName);
        if (!tokenValid()) return done;
        var fileId = cached && cached.driveFileId;
        var remote = fileId ? Promise.resolve({ driveFileId: fileId })
          : findFile(projectName);
        return done.then(function () { return remote; })
          .then(function (found) {
            if (found) return deleteFromDrive(found.driveFileId);
          });
      });
    });
  }

  // Upload every dirty cache record. Called after (re)connect and can be
  // called manually. Failures leave records dirty for the next attempt.
  function flushDirty() {
    if (!tokenValid()) return Promise.resolve(0);
    return cacheAll().then(function (recs) {
      var dirty = recs.filter(function (r) { return r.dirty; });
      if (!dirty.length) return 0;
      setState('syncing', 'Syncing ' + dirty.length + ' project(s)…');
      var chain = Promise.resolve(0);
      dirty.forEach(function (rec) {
        chain = chain.then(function (count) {
          return saveProject(rec.name, rec.base64, rec.updatedAt)
            .then(function () { return count + 1; })
            .catch(function () { return count; });
        });
      });
      return chain.then(function (count) {
        if (tokenValid()) setState('connected',
          count ? 'All projects synced to Google Drive.' : '');
        return count;
      });
    });
  }

  // ---- autosave debounce ---------------------------------------------------
  // scheduleSave(name, provider): provider() returns base64 (or a promise
  // of it) — called at flush time so we always upload the latest content,
  // never a stale snapshot captured at keystroke time.
  var pendingSaves = {}; // name -> {provider, timer, firstAt, waiters}

  function scheduleSave(projectName, provider) {
    var entry = pendingSaves[projectName];
    if (!entry) {
      entry = pendingSaves[projectName] = {
        provider: provider, timer: null, firstAt: Date.now(), waiters: []
      };
    }
    entry.provider = provider;
    var promise = new Promise(function (resolve, reject) {
      entry.waiters.push({ resolve: resolve, reject: reject });
    });
    var wait = Math.min(DEBOUNCE_MS,
      Math.max(0, MAX_WAIT_MS - (Date.now() - entry.firstAt)));
    clearTimeout(entry.timer);
    entry.timer = setTimeout(function () { flushSave(projectName); }, wait);
    return promise;
  }

  function flushSave(projectName) {
    var entry = pendingSaves[projectName];
    if (!entry) return Promise.resolve();
    delete pendingSaves[projectName];
    clearTimeout(entry.timer);
    return Promise.resolve()
      .then(entry.provider)
      .then(function (base64) {
        if (!base64) throw new Error('Nothing to save for ' + projectName);
        return saveProject(projectName, base64, Date.now());
      })
      .then(function (result) {
        entry.waiters.forEach(function (w) { w.resolve(result); });
        return result;
      })
      .catch(function (e) {
        entry.waiters.forEach(function (w) { w.reject(e); });
        // Local cache already holds the work if saveProject got that far;
        // surface the problem but never lose the editing session over it.
        if (state !== 'expired') setState('error', e.message);
        throw e;
      });
  }

  // Best-effort flush when the tab closes: cache writes are fast and the
  // dirty flag guarantees upload on next connect even if this is cut short.
  window.addEventListener('beforeunload', function () {
    Object.keys(pendingSaves).forEach(function (name) { flushSave(name); });
  });

  // ---- export to visible Drive (drive.file, incremental) ------------------
  // Only requested when the user explicitly exports, keeping the first
  // consent screen to the single appdata scope.
  function exportToDrive(projectName, base64) {
    // Redirect sign-in already grants drive.file, so no second popup.
    if (tokenValid() && grantedScopes.indexOf(SCOPE_FILE) !== -1) {
      return uploadExport(projectName, base64);
    }
    return loadGis().then(function () {
      return new Promise(function (resolve, reject) {
        var client = window.google.accounts.oauth2.initTokenClient({
          client_id: CLIENT_ID,
          scope: SCOPE_APPDATA + ' ' + SCOPE_FILE,
          callback: function (response) {
            if (response.error) { reject(new Error(response.error)); return; }
            if (!window.google.accounts.oauth2
                .hasGrantedAllScopes(response, SCOPE_FILE)) {
              reject(new Error('Export permission was not granted.'));
              return;
            }
            accessToken = response.access_token;
            tokenExpiresAt = Date.now() +
              (response.expires_in || 3600) * 1000;
            grantedScopes = response.scope || grantedScopes;
            saveToken();
            setState('connected');
            resolve();
          },
          error_callback: function () {
            reject(new Error('Google sign-in popup was closed or blocked.'));
          }
        });
        client.requestAccessToken({ prompt: '' });
      });
    }).then(function () { return uploadExport(projectName, base64); });
  }

  function uploadExport(projectName, base64) {
      var boundary = 'appgenie-' + Math.random().toString(36).slice(2);
      var head = '--' + boundary + '\r\n' +
        'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
        JSON.stringify({ name: fileNameFor(projectName) }) + '\r\n' +
        '--' + boundary + '\r\n' +
        'Content-Type: application/octet-stream\r\n\r\n';
      var body = new Blob(
        [head, base64ToBytes(base64), '\r\n--' + boundary + '--']);
      return driveFetch(DRIVE_UPLOAD + '/files?uploadType=multipart' +
          '&fields=id,name,webViewLink', {
        method: 'POST',
        headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
        body: body
      }).then(function (r) { return r.json(); });
  }

  // ---- minimal UI ----------------------------------------------------------
  // One small fixed button, bottom-right. Deliberately plain: the real
  // toolbar integration belongs to the GWT side via onStateChange, but the
  // app must be usable (and reconnectable) even before that lands.
  var button = null;
  var statusEl = null;
  var gate = null;

  function ensureUi() {
    if (button || !document.body) return;
    button = document.createElement('button');
    button.type = 'button';
    button.style.cssText = 'position:fixed;right:16px;bottom:16px;' +
      'z-index:99999;padding:8px 14px;border-radius:20px;border:1px solid ' +
      '#dadce0;background:#fff;color:#3c4043;font:14px sans-serif;' +
      'box-shadow:0 1px 4px rgba(0,0,0,.25);cursor:pointer';
    statusEl = document.createElement('div');
    statusEl.style.cssText = 'position:fixed;right:16px;bottom:58px;' +
      'z-index:99999;max-width:320px;padding:8px 12px;border-radius:8px;' +
      'background:#202124;color:#e8eaed;font:13px sans-serif;display:none';
    button.addEventListener('click', function () {
      if (state === 'connected' || state === 'syncing') {
        if (window.confirm('Disconnect Google Drive? Projects stay in ' +
            'your Drive and in this browser.')) disconnect();
      } else {
        connect().catch(function () { /* state already shows the reason */ });
      }
    });
    document.body.appendChild(statusEl);
    document.body.appendChild(button);
    // Login gate: AppGenie starts with the user's own Google account.
    // Signing in connects their Drive at the same time, so projects are
    // backed up to their own Drive from the first save.
    gate = document.createElement('div');
    gate.style.cssText = 'position:fixed;inset:0;z-index:2147483647;' +
      'background:#f8fafc;display:flex;align-items:center;' +
      'justify-content:center;font-family:sans-serif;height:100dvh;' +
      'box-sizing:border-box;padding:16px';
    gate.innerHTML =
      '<div style="text-align:center;width:100%;max-width:360px;padding:32px;' +
      'box-sizing:border-box;margin:auto;' +
      'background:#fff;border-radius:16px;box-shadow:0 4px 24px rgba(0,0,0,.12)">' +
      '<img src="static/images/appgenie_logo.png" alt="AppGenie" ' +
      'style="width:72px;height:72px;object-fit:contain">' +
      '<h1 style="font-size:24px;margin:16px 0 8px;color:#202124">AppGenie</h1>' +
      '<p style="color:#5f6368;font-size:14px;line-height:1.5;margin:0 0 24px">' +
      'Sign in with your Google account. Your projects are saved in ' +
      'your own Google Drive.</p>' +
      // A plain link, not a JS button: even if a script above dies or
      // an invisible GWT overlay eats clicks, tapping this navigates
      // straight to Google. href is filled in right after insertion.
      '<a id="appgenie-google-login" href="#" ' +
      'style="display:block;width:100%;padding:12px;border-radius:24px;' +
      'border:1px solid #dadce0;box-sizing:border-box;text-decoration:none;' +
      'background:#fff;color:#3c4043;font-size:15px;cursor:pointer">' +
      'Sign in with Google</a>' +
      '<p id="appgenie-login-status" style="color:#b3261e;font-size:13px;' +
      'min-height:18px;margin:12px 0 0"></p></div>';
    document.body.appendChild(gate);
    var loginLink = gate.querySelector('#appgenie-google-login');
    if (CLIENT_ID && window.location.protocol === 'https:') {
      loginLink.href = buildAuthUrl();
    }
    loginLink.addEventListener('click', function (ev) {
      if (window.location.protocol === 'https:' && CLIENT_ID) {
        // Let the plain link navigate; just show progress. Refresh the
        // href so the state value is the one stored for this attempt.
        loginLink.href = buildAuthUrl();
        setState('connecting');
        return;
      }
      ev.preventDefault();
      connect().catch(function () { /* status line shows the reason */ });
    });
    renderButton();
  }

  function renderButton() {
    if (!button) return;
    var labels = {
      unconfigured: 'Google Drive not set up yet',
      disconnected: 'Connect Google Drive',
      connecting: 'Connecting…',
      connected: 'Drive connected ✓',
      expired: 'Reconnect Google Drive',
      syncing: 'Syncing to Drive…',
      error: 'Drive sync problem — retry'
    };
    button.textContent = labels[state] || state;
    button.disabled = state === 'unconfigured' || state === 'connecting';
    button.style.opacity = button.disabled ? '0.6' : '1';
    button.style.cursor = button.disabled ? 'default' : 'pointer';
    var message = state === 'unconfigured'
      ? 'Google Drive sync is not configured yet (missing client ID). ' +
        'Projects are saved in this browser only for now.'
      : stateDetail;
    statusEl.textContent = message;
    statusEl.style.display = message ? 'block' : 'none';
    if (gate) {
      var signedIn = state === 'connected' || state === 'syncing';
      gate.style.display = signedIn ? 'none' : 'flex';
      var loginBtn = gate.querySelector('#appgenie-google-login');
      if (loginBtn) {
        loginBtn.textContent = state === 'connecting'
          ? 'Connecting…' : (message && state !== 'connected'
            ? 'Try again: Sign in with Google' : 'Sign in with Google');
        loginBtn.style.pointerEvents =
          state === 'connecting' ? 'none' : 'auto';
      }
      var loginStatus = gate.querySelector('#appgenie-login-status');
      if (loginStatus) {
        loginStatus.textContent = state === 'connecting'
          ? 'Connecting to Google…' : (message || '');
      }
    }
    if (state === 'connected' && message) {
      setTimeout(function () {
        if (state === 'connected') statusEl.style.display = 'none';
      }, 4000);
    }
  }

  // ---- public API ------------------------------------------------------------
  window.AppGenieDrive = {
    isConfigured: function () { return !!CLIENT_ID; },
    getState: function () { return state; },
    onStateChange: onStateChange,
    connect: connect,
    disconnect: disconnect,
    // Exposed for headless checks of the redirect flow.
    buildAuthUrl: buildAuthUrl,
    handleRedirectFragment: handleRedirectFragment,
    listProjects: listProjects,
    saveProject: saveProject,
    loadProject: loadProject,
    deleteProject: deleteProject,
    scheduleSave: scheduleSave,
    flushDirty: flushDirty,
    exportToDrive: exportToDrive,
    // For the GWT facade (DriveSync.base64Of); a native JsType cannot
    // carry a JSNI body, so this lives here.
    base64Of: function (record) { return record ? record.base64 : null; },
    // Local-cache-only views, for offline project lists.
    listCached: function () {
      return cacheAll().then(function (recs) {
        return recs.map(function (r) {
          return { name: r.name, updatedAt: r.updatedAt, dirty: !!r.dirty };
        });
      });
    }
  };

  // Returning from the redirect sign-in? Take the token from the
  // fragment first; only fall back to a saved token when there is none.
  if (handleRedirectFragment()) {
    if (tokenValid()) {
      try { flushDirty().catch(function () {}); } catch (e) {}
    }
  } else {
    restoreToken();
  }
  // Preload GIS now so the login tap can open the popup synchronously;
  // loading it after the tap gets the popup blocked on phones.
  if (CLIENT_ID) loadGis().catch(function () { /* tap will retry */ });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureUi);
  } else {
    ensureUi();
  }
  renderButton();
})();
