(function () {
        'use strict';

        // FFmpeg engine files are resolved as complete SETS, never file
        // by file: one attempt uses exactly one set for everything —
        // ffmpeg.js, the worker (814.ffmpeg.js), util, ffmpeg-core.js
        // and ffmpeg-core.wasm. Mixing sets is what broke the GitHub
        // Pages deployment: the core URLs switched to a CDN while the
        // worker URL stayed at the bundled relative path, which does
        // not exist when only index.html was copied there, so
        // ffmpeg.load() hung until the 90s timeout on every CDN
        // attempt. Versions are pinned: util is 0.12.1 on purpose —
        // the 0.12.2 UMD build is broken upstream ("exports is not
        // defined") and must never be used.
        var ASSET_BASE = new URL('assets/ffmpeg/', document.baseURI).href;
        var ENGINE_SOURCES = [
          { label: '同梱ファイル',
            ffmpegJS: ASSET_BASE + 'ffmpeg.js',
            workerJS: ASSET_BASE + '814.ffmpeg.js',
            utilJS: ASSET_BASE + 'util.js',
            coreJS: ASSET_BASE + 'ffmpeg-core.js',
            coreWasm: ASSET_BASE + 'ffmpeg-core.wasm' },
          { label: 'jsdelivr',
            ffmpegJS: 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.15/dist/umd/ffmpeg.js',
            workerJS: 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.15/dist/umd/814.ffmpeg.js',
            utilJS: 'https://cdn.jsdelivr.net/npm/@ffmpeg/util@0.12.1/dist/umd/index.js',
            coreJS: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.js',
            coreWasm: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.wasm' },
          { label: 'unpkg',
            ffmpegJS: 'https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/umd/ffmpeg.js',
            workerJS: 'https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/umd/814.ffmpeg.js',
            utilJS: 'https://unpkg.com/@ffmpeg/util@0.12.1/dist/umd/index.js',
            coreJS: 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.js',
            coreWasm: 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.wasm' }
        ];
        // Which ENGINE_SOURCES set provided the current library globals
        // (FFmpegWASM / FFmpegUtil). The static <script> tags above are
        // the bundled set, so if both globals already exist they came
        // from set 0; -1 = no usable globals yet.
        var libSourceIdx = (window.FFmpegWASM && window.FFmpegUtil) ? 0 : -1;
        var VIDEO_PLAYABLE = ['h264', 'hevc', 'mpeg4'];
        var AUDIO_PLAYABLE = ['aac', 'mp3', 'alac'];
        var AUDIO_COPY_PLAYABLE = ['aac', 'mp3'];
        var OK_EXT = ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'ts', 'm2ts', 'mts', 'm2t', 'mpg', 'mpeg', 'vob', 'm2v', '3gp', '3g2', 'wmv', 'flv', 'f4v', 'ogv', 'asf'];
        var TS_EXT = ['ts', 'm2ts', 'mts'];

        // App version, shown at the right end of the tab bar so it
        // is always visible on every tab. Bump this one constant on
        // each release; the label renders as "v" + APP_VERSION.
        var APP_VERSION = '0.2.2';

        var $ = function (id) { return document.getElementById(id); };
        $('appVersion').textContent = 'v' + APP_VERSION;
        var drop = $('drop'), fileInput = $('fileInput'), pickBtn = $('pickBtn');
        var infoPanel = $('infoPanel'), probeBtn = $('probeBtn'), convertBtn = $('convertBtn'), resetBtn = $('resetBtn');
        var progressPanel = $('progressPanel'), progressTitle = $('progressTitle');
        var barFill = $('barFill'), statusText = $('statusText'), statusSub = $('statusSub'), cancelBtn = $('cancelBtn');
        var resultPanel = $('resultPanel'), preview = $('preview'), downloadBtn = $('downloadBtn'), shareBtn = $('shareBtn'), againBtn = $('againBtn');
        var errorBox = $('errorBox');
        var modePicker = $('modePicker'), qualitySelect = $('qualitySelect'), qualityNote = $('qualityNote'), previewError = $('previewError');
        var singleResult = $('singleResult'), partsResult = $('partsResult'), partsList = $('partsList'), partsSummary = $('partsSummary');
        var previewLoadBtn = $('previewLoadBtn'), previewSkippedNote = $('previewSkippedNote'), largeSaveNote = $('largeSaveNote');
        var saveNote = $('saveNote');
        var backupPanel = $('backupPanel'), backupInfo = $('backupInfo'), restoreBtn = $('restoreBtn'), discardBackupBtn = $('discardBackupBtn');
        var backupStatus = $('backupStatus'), deleteBackupBtn = $('deleteBackupBtn');
        // Above this size the result is NEVER handed to
        // navigator.share: passing a GB-scale File to the iOS
        // share sheet exhausts memory and kills the page (this
        // is exactly what happened with the joined 1.6GB result
        // — the join itself was fine). Large results save ONLY
        // through the download anchor, whose object URL the
        // browser streams to disk without loading it into
        // memory. At or below this size sharing stays primary.
        var SHARE_LIMIT = 500 * 1024 * 1024; // 500MB
        // Above this size the joined result is NOT auto-loaded into
        // the <video> preview (Safari can fail / OOM just building
        // the preview for a GB-scale Blob, which would take the
        // whole result screen down with it). Saving never depends
        // on the preview. This is a preview-only threshold — the
        // join itself has NO size limit of any kind.
        var PREVIEW_AUTOLOAD_LIMIT = 1024 * 1024 * 1024; // 1GB

        var ffmpeg = null;
        var loaded = false;
        var busy = false;
        var cancelled = false;
        var currentFile = null;
        var inputName = '';
        var outputName = 'output.mp4';
        var plan = null;           // {mode, args, videoCodec, audioCodec, videoCopy, audioCopy, duration, quality}
        var probedInfo = null;     // last probe result, used to rebuild the plan when the quality mode changes
        var logBuffer = null;      // string[] while probing
        var resultBlob = null;
        var resultURL = null;
        // Large-file handling (memory countermeasure; the quality
        // settings are never changed for large files). The whole file is
        // NEVER read into memory at once: probing uses only a head slice,
        // and conversion of large files reads the input lazily through a
        // WORKERFS mount (or, failing that, 32MB chunk files + concat).
        var LARGE_THRESHOLD = 100 * 1024 * 1024;   // > 100MB: lazy load + segmented mode
        var EXTREME_THRESHOLD = 1024 * 1024 * 1024; // > 1GB: warn before starting
        var HEAD_PROBE_BYTES = 16 * 1024 * 1024;   // probe reads only this head slice
        var CHUNK_BYTES = 32 * 1024 * 1024;        // chunked-loading slice size
        var MOUNT_POINT = '/mnt';
        var preparedInput = null;  // {mode:'workerfs'|'chunk'|'memfs', path, files[]} while an input is prepared
        var stagedProbeInput = false; // small file: the probe already wrote the whole file into the FS as inputName, so convert reuses it instead of reading/writing the file a second time
        var segmentedFallbackPending = false; // a large copy-mode single pass is handing over to the segmented path
        var resultParts = [];      // [{name, blob, url, verify}] in segmented mode
        var segState = null;       // {index, count} while converting a part
        var joining = false;       // true while the moov-merge join runs (progress label)
        var extractMethod = null;  // 'A' | 'B': extraction seek method locked in by the first successful part
        var extractMap = null;     // 'M1' | 'M2' | 'M3': stream-map strategy locked in together with it
        var inputModeLock = null;  // 'workerfs' | 'chunk': lazy input mode locked in together with it
        var lastExtractLogTail = ''; // tail of the latest extraction FFmpeg log, shown when extraction fails completely
        var engineCrashDetected = false; // legacy flag, kept cleared: true crashes are now reported per-attempt via {crashed} from tryExtractOnce (exec promise rejection / no log at all), never from "Aborted" appearing in a log
        var segmenting = false;    // true during a segmented conversion run
        var startTime = 0;
        var timerId = null;

        function showError(msg) {
          errorBox.textContent = msg;
          errorBox.classList.remove('hidden');
        }
        function hideError() { errorBox.classList.add('hidden'); errorBox.textContent = ''; }

        function fmtSize(bytes) {
          if (bytes == null) return '—';
          var units = ['B', 'KB', 'MB', 'GB'];
          var i = 0, n = bytes;
          while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
          return (i === 0 ? n : n.toFixed(n >= 100 ? 0 : 1)) + ' ' + units[i];
        }
        function fmtDuration(sec) {
          if (!isFinite(sec) || sec == null) return '—';
          sec = Math.round(sec);
          var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
          function p(x) { return (x < 10 ? '0' : '') + x; }
          return (h > 0 ? h + ':' + p(m) : m) + ':' + p(s);
        }
        function fmtElapsed(ms) {
          var sec = Math.floor(ms / 1000);
          var m = Math.floor(sec / 60), s = sec % 60;
          return (m > 0 ? m + '分' : '') + s + '秒';
        }

        /* ---------------- ffmpeg lifecycle ---------------- */

        var lastProgressAt = 0;
        function attachHandlers() {
          ffmpeg.on('log', function (e) {
            if (logBuffer) logBuffer.push(e.message);
          });
          ffmpeg.on('progress', function (e) {
            if (!busy || cancelled) return;
            // Throttle DOM writes: ffmpeg.wasm fires progress many
            // times per second, and each write below can force a
            // layout. At most one update per 100ms is plenty for a
            // progress bar (the final 100% is set explicitly by the
            // callers, so dropping intermediate events loses
            // nothing).
            var nowP = Date.now();
            if (e.progress < 1 && nowP - lastProgressAt < 100) return;
            lastProgressAt = nowP;
            var p = e.progress;
            if (!isFinite(p)) return;
            p = Math.max(0, Math.min(1, p));
            if (segState) {
              if (segState.count > 0) {
                // Overall progress: finished parts + this part's progress.
                var overall = (segState.index + p) / segState.count;
                barFill.style.width = (overall * 100).toFixed(1) + '%';
                statusText.textContent = 'パート ' + (segState.index + 1) + ' / ' + segState.count + ' を' + (convMode === 'compress' ? '圧縮中… ' : '変換中… ') + (planPassLabel ? planPassLabel + ' ' : '') + Math.round(p * 100) + '%';
                statusSub.textContent = '全体 ' + Math.round(overall * 100) + '%';
              } else {
                // Total part count unknown (duration not measurable):
                // show only this part's progress.
                barFill.style.width = (p * 100).toFixed(1) + '%';
                statusText.textContent = 'パート ' + (segState.index + 1) + ' を' + (convMode === 'compress' ? '圧縮中… ' : '変換中… ') + (planPassLabel ? planPassLabel + ' ' : '') + Math.round(p * 100) + '%';
                statusSub.textContent = '';
              }
              return;
            }
            if (joining) {
              barFill.style.width = (p * 100).toFixed(1) + '%';
              statusText.textContent = 'パートを1本の動画に連結しています… ' + Math.round(p * 100) + '%';
              statusSub.textContent = '';
              return;
            }
            barFill.style.width = (p * 100).toFixed(1) + '%';
            statusText.textContent = (convMode === 'compress' ? '圧縮中… ' : '変換中… ') + (planPassLabel ? planPassLabel + ' ' : '') + Math.round(p * 100) + '%';
            if (plan && plan.duration && e.time) {
              var doneSec = e.time / 1000000;
              statusSub.textContent = fmtDuration(doneSec) + ' / ' + fmtDuration(plan.duration) + ' 処理済み';
            }
          });
        }

        var loadSeq = 0; // incremented on cancel to invalidate an in-flight load

        function loadScript(url) {
          return new Promise(function (resolve, reject) {
            var s = document.createElement('script');
            var done = false;
            var timer = setTimeout(function () {
              if (done) return; done = true;
              reject(new Error('読み込みがタイムアウトしました(30秒): ' + url));
            }, 30000);
            s.src = url;
            s.async = true;
            s.onload = function () { if (done) return; done = true; clearTimeout(timer); resolve(); };
            s.onerror = function () { if (done) return; done = true; clearTimeout(timer); reject(new Error('読み込み失敗: ' + url)); };
            document.head.appendChild(s);
          });
        }

        // Preflight ONE engine set: HEAD-check every file of the set,
        // the worker included. If even one file is missing on the host
        // (e.g. only index.html was copied to GitHub Pages), the attempt
        // fails here — load() is never called with a half-missing set,
        // which is what used to hang silently for 90 seconds — and the
        // caller moves on to the next set. A HEAD network error also
        // fails the set (the real fetch would fail the same way). The
        // first missing file, in set order, is the one named.
        function preflightSet(src) {
          var urls = [src.ffmpegJS, src.workerJS, src.utilJS, src.coreJS, src.coreWasm];
          var checks = urls.map(function (url) {
            return fetch(url, { method: 'HEAD' }).then(function (res) {
              return (!res.ok || res.status === 404 || res.status === 410)
                ? { url: url, problem: 'HTTP ' + res.status }
                : null;
            }, function (err) {
              return { url: url, problem: '接続失敗(' + (err && err.message ? err.message : err) + ')' };
            });
          });
          return Promise.all(checks).then(function (results) {
            for (var i = 0; i < results.length; i++) {
              if (results[i]) {
                throw new Error('エンジンファイルが揃っていません: ' + results[i].url + ' (' + results[i].problem + ') — この読み込み元では起動せず、次を試します。');
              }
            }
          });
        }

        // Make the library globals (FFmpegWASM / FFmpegUtil) come from
        // THIS set. When the set differs from the one that provided the
        // current globals, ffmpeg.js is loaded again from this set: the
        // UMD recomputes its worker location from the script URL it was
        // loaded with, so the worker it would spawn belongs to the same
        // set as everything else. (Letting the globals stay with an
        // earlier set while the core switched was the GitHub Pages
        // hang: the worker URL pointed at a bundled file that does not
        // exist there, and load() waited forever.) util is loaded the
        // same way when it is missing or from another set.
        function ensureLibsForSet(idx, src) {
          var needFFmpeg = !(window.FFmpegWASM && libSourceIdx === idx);
          var needUtil = !(window.FFmpegUtil && libSourceIdx === idx);
          if (!needFFmpeg && !needUtil) return Promise.resolve();
          var jobs = [];
          if (needFFmpeg) jobs.push(loadScript(src.ffmpegJS));
          if (needUtil) jobs.push(loadScript(src.utilJS));
          return Promise.all(jobs).then(function () {
            if (!window.FFmpegWASM) throw new Error('ffmpeg.js を読み込んでも FFmpegWASM が定義されませんでした: ' + src.ffmpegJS);
            if (!window.FFmpegUtil) throw new Error('util を読み込んでも FFmpegUtil が定義されませんでした: ' + src.utilJS);
            libSourceIdx = idx;
          });
        }

        // ffmpeg.load() constructs its Worker synchronously from a URL
        // derived from ffmpeg.js. Hand it a blob URL of THIS set's
        // worker script instead, via a one-shot Worker bridge: swap the
        // constructor for just that call and replace the first
        // 814.ffmpeg.js construction with the pre-fetched blob (classic
        // worker, options untouched). This both pins the worker to the
        // chosen set and sidesteps the cross-origin Worker restriction
        // when the set is a CDN. Passing the blob as classWorkerURL
        // does NOT work: the library forces {type:'module'} for
        // classWorkerURL, while 814.ffmpeg.js is a classic script that
        // loads the core with importScripts(), which throws in module
        // workers.
        function loadEngine(instance, config, workerBlobURL) {
          if (!workerBlobURL) return instance.load(config);
          var OrigWorker = window.Worker;
          var used = false;
          function BridgedWorker(url, options) {
            var href = String(url);
            if (!used && href.indexOf('blob:') !== 0 && /\/814\.ffmpeg\.js($|[?#])/.test(href)) {
              used = true;
              return new OrigWorker(workerBlobURL, options);
            }
            return new OrigWorker(url, options);
          }
          BridgedWorker.prototype = OrigWorker.prototype;
          window.Worker = BridgedWorker;
          try {
            return instance.load(config);
          } finally {
            window.Worker = OrigWorker;
          }
        }

        /* ---------------- engine persistent cache ----------------
           The engine files (core.js + core.wasm + worker, ~32MB)
           used to be fetched from the network on EVERY page open —
           the single biggest wait in the tool. They are now stored
           in Cache Storage under a versioned name on first download
           and served from the device afterwards: no network, no
           re-download. Bumping ENGINE_CACHE_NAME (tied to the
           pinned core version) abandons the old cache, which
           cleanupOldEngineCaches() deletes. Within one page session
           the blob URLs are also kept in engineBlobCache, so even
           an engine restart after a crash reuses them instead of
           fetching anything again. Cache Storage may be unavailable
           (private mode / some in-app browsers): every path then
           falls back to the plain network fetch, exactly as before.
        */
        var ENGINE_CACHE_NAME = 'ffmpeg-engine-v3-core0.12.10';
        var engineBlobCache = {}; // url -> blob URL, this page session only
        var engineServedFromCache = false;
        function engineCacheOpen() {
          try {
            if (!('caches' in window)) return Promise.resolve(null);
            return caches.open(ENGINE_CACHE_NAME).catch(function () { return null; });
          } catch (e) { return Promise.resolve(null); }
        }
        function cleanupOldEngineCaches() {
          try {
          if (!('caches' in window) || !caches.keys) return;
          caches.keys().then(function (keys) {
            keys.forEach(function (k) {
              if (k.indexOf('ffmpeg-engine-') === 0 && k !== ENGINE_CACHE_NAME) {
                caches.delete(k).catch(function () {});
              }
            });
          }).catch(function () {});
          } catch (e) {}
        }
        function engineCacheHasAll(urls) {
          return engineCacheOpen().then(function (cache) {
            if (!cache) return false;
            return Promise.all(urls.map(function (u) {
              if (engineBlobCache[u]) return true;
              return cache.match(u).then(function (r) { return !!r; }, function () { return false; });
            })).then(function (rs) { return rs.every(Boolean); });
          }).catch(function () { return false; });
        }
        // Preflight that costs nothing when the set is already
        // cached on the device: no HEAD round-trips at all.
        function preflightSetFast(src) {
          var urls = [src.coreJS, src.coreWasm, src.workerJS];
          return engineCacheHasAll(urls).then(function (has) {
            if (has) return undefined;
            return preflightSet(src);
          });
        }

        // fetch() with byte progress, returned as a blob URL.
        // Order: session blob-URL reuse -> Cache Storage -> network
        // (streamed, with progress, and stored into the cache for
        // next time once the download completes).
        function fetchBlobURL(url, mimeType, report) {
          if (engineBlobCache[url]) {
            if (report) report(1, 1);
            return Promise.resolve(engineBlobCache[url]);
          }
          return engineCacheOpen().then(function (cache) {
            if (!cache) return null;
            return cache.match(url).then(function (res) {
              return res ? res.blob() : null;
            }, function () { return null; });
          }).then(function (cachedBlob) {
            if (cachedBlob) {
              engineServedFromCache = true;
              var cu = URL.createObjectURL(cachedBlob.type ? cachedBlob : new Blob([cachedBlob], { type: mimeType }));
              engineBlobCache[url] = cu;
              if (report) report(cachedBlob.size, cachedBlob.size);
              return cu;
            }
            return fetch(url).then(function (res) {
              if (!res.ok) throw new Error('HTTP ' + res.status + ' (' + url + ')');
              var total = parseInt(res.headers.get('Content-Length') || '0', 10) || 0;
              if (!res.body || !res.body.getReader) {
                return res.blob().then(function (b) {
                  if (report) report(total || b.size, total || b.size);
                  return b;
                });
              }
              var reader = res.body.getReader();
              var chunks = [], received = 0;
              function pump() {
                return reader.read().then(function (r) {
                  if (r.done) return null;
                  chunks.push(r.value);
                  received += r.value.byteLength;
                  if (report) report(received, total);
                  return pump();
                });
              }
              return pump().then(function () {
                return new Blob(chunks, { type: mimeType });
              });
            }).then(function (blob) {
              var u = URL.createObjectURL(blob.type ? blob : new Blob([blob], { type: mimeType }));
              engineBlobCache[url] = u;
              // Store for next time in the background; a cache
              // failure must never fail the load itself.
              engineCacheOpen().then(function (cache) {
                if (cache) cache.put(url, new Response(blob, { headers: { 'Content-Type': mimeType } })).catch(function () {});
              });
              return u;
            });
          }).catch(function (err) {
            throw new Error((err && err.message ? err.message : err) + ' [' + url + ']');
          });
        }

        function withTimeout(promise, ms, label) {
          return Promise.race([
            promise,
            new Promise(function (resolve, reject) {
              setTimeout(function () { reject(new Error(label + 'がタイムアウトしました(' + Math.round(ms / 1000) + '秒)')); }, ms);
            })
          ]);
        }

        // Read ONE Blob/File slice into memory. This is the only way file
        // bytes ever enter JS memory, and callers must pass a bounded
        // slice (head probe / one 32MB chunk / a small file at conversion
        // time) — never a large file as a whole.
        function sliceToUint8Array(slice) {
          return blobToUint8Array(slice);
        }
        // Small files only (<= LARGE_THRESHOLD), called at conversion
        // start — never at selection or probe time. Refuses large files
        // outright instead of falling back to a whole-file read.
        function smallFileToUint8Array(file) {
          if (file.size > LARGE_THRESHOLD) {
            return Promise.reject(new Error('この端末では大きいファイルを読み込めません'));
          }
          if (window.FFmpegUtil && window.FFmpegUtil.fetchFile) return window.FFmpegUtil.fetchFile(file);
          return file.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
        }

        /* ---------------- engine loading (shared + preloaded) ----------------
           loadFFmpeg() is deduplicated: while one load is in flight,
           every caller (idle preload, probe, convert) joins the SAME
           promise instead of starting a second download / startup —
           progress callbacks are registered as listeners and all of
           them are notified. Once loaded, the instance is kept alive
           and reused for every conversion in this page session; it
           is terminated only on cancel or a true crash. */
        var engineLoadPromise = null;
        var engineProgressListeners = [];

        function setEngineStatus(text) {
          var el = $('engineStatus');
          if (el) el.textContent = text;
        }
        function notifyEngineProgress(text, ratio) {
          if (ratio != null && ratio >= 1) {
            setEngineStatus('変換エンジン: 準備完了' + (engineServedFromCache ? '(端末内キャッシュから読み込みました)' : ''));
          } else if (ratio != null) {
            setEngineStatus('変換エンジン: 読み込み中… ' + Math.round(ratio * 100) + '%');
          } else {
            setEngineStatus('変換エンジン: 読み込み中…');
          }
          engineProgressListeners.slice().forEach(function (fn) {
            try { fn(text, ratio); } catch (e) {}
          });
        }

        // onProgress(text, ratio|null): engine download/startup progress.
        // Each attempt uses ONE engine set end to end (see
        // ENGINE_SOURCES): preflight the whole set (worker included —
        // skipped entirely when the set is already in the on-device
        // cache), load the library scripts from the set, fetch the
        // set's core / wasm / worker (from Cache Storage when
        // available) as blob URLs, and start the engine with exactly
        // those. No URL is ever resolved from a different set than
        // the chosen one, and load() is only called for a set whose
        // files all answered the preflight.
        function loadFFmpeg(onProgress) {
          if (loaded) return Promise.resolve();
          if (onProgress) engineProgressListeners.push(onProgress);
          if (engineLoadPromise) return engineLoadPromise;
          var seq = loadSeq;
          function checkSeq() { if (seq !== loadSeq) throw new Error('__cancelled__'); }
          var errors = [];
          function attempt(idx) {
            if (idx >= ENGINE_SOURCES.length) {
              throw new Error('変換エンジン(FFmpeg、約32MB)の読み込みに失敗しました。試した読み込み元とエラー:\n' + errors.join('\n') + '\n通信環境を確認して、ページを再読み込みしてください。index.html だけを置いた場合は CDN から自動で読み込む設定のため、CDN(cdn.jsdelivr.net / unpkg.com)へ接続できる環境が必要です。');
            }
            checkSeq();
            var src = ENGINE_SOURCES[idx];
            var baseText = '変換エンジン(FFmpeg、約31MB)を読み込んでいます…[' + src.label + ']';
            notifyEngineProgress(baseText, 0);
            var got = { js: 0, wasm: 0 }, tot = { js: 0, wasm: 0 };
            function rep() {
              var g = got.js + got.wasm, tt = tot.js + tot.wasm;
              notifyEngineProgress(baseText, tt > 0 ? g / tt : null);
            }
            var blobURLs = [];
            return preflightSetFast(src).then(function () {
              checkSeq();
              return ensureLibsForSet(idx, src);
            }).then(function () {
              checkSeq();
              return withTimeout(Promise.all([
                fetchBlobURL(src.coreJS, 'text/javascript', function (r, tt2) { got.js = r; tot.js = tt2; rep(); }),
                fetchBlobURL(src.coreWasm, 'application/wasm', function (r, tt2) { got.wasm = r; tot.wasm = tt2; rep(); }),
                fetchBlobURL(src.workerJS, 'text/javascript')
              ]), 90000, '変換エンジンファイルの読み込み(コア: ' + src.coreJS + ' / ' + src.coreWasm + ' / ワーカー: ' + src.workerJS + ')');
            }).then(function (urls) {
              blobURLs = urls;
              checkSeq();
              notifyEngineProgress('変換エンジンを起動しています…', 1);
              ffmpeg = new window.FFmpegWASM.FFmpeg();
              attachHandlers();
              return withTimeout(Promise.resolve().then(function () {
                return loadEngine(ffmpeg, { coreURL: urls[0], wasmURL: urls[1] }, urls[2]);
              }), 90000, '変換エンジンの起動(コア: ' + src.coreJS + ' / ワーカー: ' + src.workerJS + ')');
            }).then(function () {
              loaded = true;
            }).catch(function (err) {
              // Session-cached blob URLs stay valid for a later
              // retry / restart; only uncached ones are revoked.
              var cachedVals = [];
              for (var k in engineBlobCache) cachedVals.push(engineBlobCache[k]);
              blobURLs.forEach(function (u) { if (cachedVals.indexOf(u) === -1) URL.revokeObjectURL(u); });
              if (ffmpeg) { try { ffmpeg.terminate(); } catch (e) {} ffmpeg = null; }
              if (seq !== loadSeq) throw err;
              errors.push('・' + src.label + ' [コア: ' + src.coreJS + ' / ' + src.coreWasm + ' / ワーカー: ' + src.workerJS + ']: ' + (err && err.message ? err.message : err));
              return attempt(idx + 1);
            });
          }
          engineLoadPromise = attempt(0).then(function () {
            engineLoadPromise = null;
            engineProgressListeners = [];
            setEngineStatus('変換エンジン: 準備完了' + (engineServedFromCache ? '(端末内キャッシュから読み込みました)' : ''));
          }, function (err) {
            engineLoadPromise = null;
            engineProgressListeners = [];
            if (!(err && err.message === '__cancelled__')) {
              setEngineStatus('変換エンジン: 読み込みに失敗しました(変換時に再試行します)');
            }
            throw err;
          });
          return engineLoadPromise;
        }

        // Start loading the engine in the page's idle time, so by
        // the time the user has picked a file and pressed probe /
        // convert, startup is already done. Skipped on save-data
        // connections (the load then starts on file selection
        // instead, still in parallel with the user's next steps).
        function scheduleEnginePreload() {
          if (loaded || engineLoadPromise) return;
          try {
            if (navigator.connection && navigator.connection.saveData) return;
          } catch (e) {}
          setEngineStatus('変換エンジン: 裏で先読みしています…');
          var run = function () { if (!loaded) loadFFmpeg(null).catch(function () {}); };
          if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 3000 });
          else setTimeout(run, 800);
        }
        // File selected: make sure the engine is on its way NOW, in
        // parallel with the user reading the file info / choosing a
        // quality mode, instead of starting only when probe is
        // pressed. Joins the preload if one is already running.
        function ensureEngineLoadingInBackground() {
          if (loaded || engineLoadPromise) return;
          loadFFmpeg(null).catch(function () {});
        }

        /* ---------------- large-file helpers ---------------- */

        function isLargeFile() { return !!(currentFile && currentFile.size > LARGE_THRESHOLD); }
        function isExtremeFile() { return !!(currentFile && currentFile.size > EXTREME_THRESHOLD); }
        // Shorter segments for bigger inputs, so a single part (input
        // segment + output + work buffers) stays well under the heap cap.
        function segmentTimeForSize(bytes) {
          if (bytes > 1024 * 1024 * 1024) return 60;
          if (bytes > 500 * 1024 * 1024) return 90;
          return 180;
        }
        function deleteFileSafe(name) {
          if (!ffmpeg) return Promise.resolve();
          return ffmpeg.deleteFile(name).catch(function () {});
        }
        // Terminate the current instance and load a fresh one. MEMFS lives
        // inside the WASM heap, so everything needed later must already
        // have been read out to Blobs before calling this.
        function restartFFmpeg() {
          try { if (ffmpeg) ffmpeg.terminate(); } catch (e) {}
          ffmpeg = null;
          loaded = false;
          return loadFFmpeg(function (t, r) {
            statusText.textContent = t + (r != null && r < 1 ? ' ' + Math.round(r * 100) + '%' : '');
          });
        }
        function readFileToBlob(name, type) {
          return ffmpeg.readFile(name).then(function (data) {
            var srcBytes = data instanceof Uint8Array ? data : new Uint8Array(data);
            var plainCopy = new Uint8Array(srcBytes.length);
            plainCopy.set(srcBytes);
            return new Blob([plainCopy], { type: type });
          });
        }
        function checkCancelled() { if (cancelled) throw new Error('__cancelled__'); }
        function blobToUint8Array(blob) {
          if (blob.arrayBuffer) return blob.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
          return new Promise(function (resolve, reject) {
            var r = new FileReader();
            r.onload = function () { resolve(new Uint8Array(r.result)); };
            r.onerror = function () { reject(r.error || new Error('読み込みに失敗しました')); };
            r.readAsArrayBuffer(blob);
          });
        }

        /* ---------- lazy input preparation (no whole-file read) ---------- */

        // Run `ffmpeg -i <path>` against an already-accessible path (a
        // MEMFS file, a WORKERFS mount path, or a concat: URL) and parse
        // the stream info from its log. Reads no file bytes into JS.
        function probeAccessiblePath(path, extraInputArgs) {
          logBuffer = [];
          var args = (extraInputArgs || []).concat(['-i', path]);
          return ffmpeg.exec(args).then(function () {
            var text = (logBuffer || []).join('\n');
            logBuffer = null;
            return parseStreams(text);
          }, function (err) {
            logBuffer = null;
            throw err;
          });
        }

        // (a) WORKERFS: mount the File itself. Nothing is copied into the
        // virtual FS; the core reads only the bytes it needs, on demand.
        function tryMountWorkerFS() {
          var fsType = (window.FFmpegWASM && window.FFmpegWASM.FFFSType && window.FFmpegWASM.FFFSType.WORKERFS) || 'WORKERFS';
          return ffmpeg.createDir(MOUNT_POINT).catch(function () {}).then(function () {
            return ffmpeg.mount(fsType, { files: [currentFile] }, MOUNT_POINT);
          }).then(function (res) {
            if (res === false) throw new Error('WORKERFS mount refused');
            return ffmpeg.listDir(MOUNT_POINT);
          }).then(function (entries) {
            var found = false;
            (entries || []).forEach(function (en) {
              var nm = typeof en === 'string' ? en : (en && en.name);
              if (nm === currentFile.name) found = true;
            });
            if (!found) throw new Error('WORKERFS mount did not expose the file');
            return { mode: 'workerfs', path: MOUNT_POINT + '/' + currentFile.name, files: [] };
          });
        }
        function unmountWorkerFS() {
          if (!ffmpeg) return Promise.resolve();
          return ffmpeg.unmount(MOUNT_POINT).catch(function () {}).then(function () {
            return ffmpeg.deleteDir(MOUNT_POINT).catch(function () {});
          });
        }

        // (b) Chunked loading: read the file 32MB at a time with
        // File.slice and write each chunk as in.partNNN into the virtual
        // FS. Only one chunk exists on the JS side at any moment. FFmpeg
        // sees the chunks as one input via the concat protocol.
        function tryChunkedInput() {
          var ext = extOf(currentFile.name);
          var names = [];
          var total = Math.ceil(currentFile.size / CHUNK_BYTES);
          function pad3(n) { return ('000' + n).slice(-3); }
          var chain = Promise.resolve();
          var writeOne = function (idx) {
            return function () {
              checkCancelled();
              statusText.textContent = 'ファイルを読み込んでいます…(' + (idx + 1) + ' / ' + total + ')';
              var start = idx * CHUNK_BYTES;
              var slice = currentFile.slice(start, Math.min(currentFile.size, start + CHUNK_BYTES));
              var name = 'in.part' + pad3(idx);
              return sliceToUint8Array(slice).then(function (bytes) {
                slice = null;
                return ffmpeg.writeFile(name, bytes).then(function () {
                  bytes = null;
                  names.push(name);
                });
              });
            };
          };
          for (var i = 0; i < total; i++) chain = chain.then(writeOne(i));
          return chain.then(function () {
            checkCancelled();
            if (!names.length) throw new Error('chunk write produced nothing');
            return { mode: 'chunk', path: 'concat:' + names.join('|'), files: names.slice() };
          }).catch(function (err) {
            // Clean up any chunk files written so far before giving up.
            var del = Promise.resolve();
            names.forEach(function (nm) { del = del.then(function () { return deleteFileSafe(nm); }); });
            return del.then(function () { throw err; });
          });
        }

        // Prepare the current file for FFmpeg without a whole-file read.
        // Large files: WORKERFS first, chunked concat second, and NO
        // whole-file fallback — if neither works the caller stops with a
        // short message instead of crashing the tab. Small files are
        // written whole, but only here (i.e. at conversion start).
        function prepareInput(forceMode) {
          if (!forceMode && stagedProbeInput) {
            stagedProbeInput = false;
            preparedInput = { mode: 'memfs', path: inputName, files: [inputName] };
            return Promise.resolve(preparedInput);
          }
          if (!isLargeFile()) {
            return smallFileToUint8Array(currentFile).then(function (data) {
              return ffmpeg.writeFile(inputName, data).then(function () {
                data = null;
                preparedInput = { mode: 'memfs', path: inputName, files: [inputName] };
                return preparedInput;
              });
            });
          }
          statusText.textContent = '大きいファイルを読み込んでいます…';
          // Forced single-mode prepare, used by the segmented extraction
          // fallback chain: errors propagate so the caller can switch to
          // the other input mode itself.
          if (forceMode === 'workerfs' || forceMode === 'chunk') {
            var attempt = (forceMode === 'chunk') ? tryChunkedInput() : tryMountWorkerFS();
            return attempt.then(function (p) {
              preparedInput = p;
              return p;
            });
          }
          return tryMountWorkerFS().then(function (p) {
            preparedInput = p;
            return p;
          }, function () {
            checkCancelled();
            return tryChunkedInput().then(function (p) {
              preparedInput = p;
              return p;
            }, function () {
              throw new Error('この端末では大きいファイルを読み込めません');
            });
          });
        }

        // Copy-mode fast path: mount the file with WORKERFS whatever
        // its size, so the remux reads it zero-copy straight from
        // disk — no whole-file MEMFS writeFile copy at all. Only if
        // the mount is refused does this fall back to the standard
        // preparation (small: MEMFS, large: mount / chunks).
        function prepareInputPreferWorkerFS() {
          if (stagedProbeInput) return prepareInput();
          return tryMountWorkerFS().then(function (pp) {
            preparedInput = pp;
            return pp;
          }, function () {
            if (cancelled) throw new Error('__cancelled__');
            return prepareInput();
          });
        }

        // Release a prepared input: unmount WORKERFS, or delete the
        // chunk / MEMFS files from the virtual FS.
        function cleanupPreparedInput() {
          var p = preparedInput;
          preparedInput = null;
          if (!p || !ffmpeg) return Promise.resolve();
          if (p.mode === 'workerfs') return unmountWorkerFS();
          var chain = Promise.resolve();
          (p.files || []).forEach(function (nm) {
            chain = chain.then(function () { return deleteFileSafe(nm); });
          });
          return chain;
        }

        // Input-side ffmpeg args for a prepared input (the chunk mode
        // needs the concat protocol whitelisted explicitly).
        function inputArgsFor(prepared, srcPath) {
          if (prepared && prepared.mode === 'chunk') {
            return ['-protocol_whitelist', 'file,concat', '-i', srcPath];
          }
          return ['-i', srcPath];
        }

        function tailLines(text, n) {
          var lines = String(text || '').split('\n').filter(function (l) { return l.trim().length > 0; });
          return lines.slice(-n).join('\n');
        }

        // Final muxer stats of an extraction run: how much video data
        // was actually written and how far the timestamps advanced.
        // An input-seek copy over an input that cannot really seek
        // exits 0 with all of these at zero — that is how an empty
        // extraction is told apart from a real one.
        function parseExtractStats(text) {
          var timeSec = null, videoKB = null, sizeKB = null, m;
          var timeRe = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/g, lastTime = null;
          while ((m = timeRe.exec(text)) !== null) lastTime = m;
          if (lastTime) timeSec = (+lastTime[1]) * 3600 + (+lastTime[2]) * 60 + (+lastTime[3]);
          var vm = /video:\s*(\d+)\s*(?:kB|KiB)\b/.exec(text);
          if (vm) videoKB = +vm[1];
          var lm = /Lsize=\s*(\d+)\s*(?:kB|KiB)\b/.exec(text);
          if (lm) { sizeKB = +lm[1]; }
          else {
            var sizeRe = /size=\s*(\d+)\s*(?:kB|KiB)\b/g, lastSize = null;
            while ((m = sizeRe.exec(text)) !== null) lastSize = m;
            if (lastSize) sizeKB = +lastSize[1];
          }
          return { timeSec: timeSec, videoKB: videoKB, sizeKB: sizeKB };
        }

        // Stream-map strategies for extraction. M1 copies every
        // stream, but some streams in broadcast .mpg files (subtitle /
        // data / caption streams, unknown codecs) cannot be stored
        // even in Matroska: the muxer then fails at the header with
        // "Could not write header … Invalid argument" and aborts.
        // Those streams could never reach the final MP4 anyway, so
        // M2 keeps video + ALL audio (multiple audio tracks survive)
        // and M3 keeps just the first video + first audio.
        function mapArgsFor(strategy) {
          if (strategy === 'M2') return ['-map', '0:v', '-map', '0:a'];
          if (strategy === 'M3') return ['-map', '0:v:0', '-map', '0:a:0?'];
          return ['-map', '0'];
        }

        // One extraction attempt for one part, verified before it
        // counts as a success. Method A is the original input seek
        // (-ss before -i): fast, but over an input that cannot really
        // seek (WORKERFS mount / concat: URL) — or when MPEG-PS start
        // timestamps confuse stream copy — it silently produces an
        // empty file instead of an error. Method B is an output seek
        // (-ss after -i): the input is read from the head and packets
        // are discarded by timestamp, so it works on any input.
        // -ignore_unknown is always passed so streams with unknown
        // codecs are skipped by the demuxer instead of reaching the
        // muxer at all. An attempt only counts when the segment is
        // non-empty (mux stats show data / advancing time), probes
        // with a video stream, and has a positive duration (probe or
        // mux stats).
        //
        // Crash detection — IMPORTANT: ffmpeg.wasm appends
        // "Aborted()" to the log of ORDINARY failures too (both
        // user-reported header-write failures ended with it), so
        // the mere presence of "Aborted" in the log is NOT a crash
        // and must never short-circuit the fallback chain: a
        // header failure under M1 is exactly what M2/M3 exist to
        // rescue. Success/failure of an attempt is decided ONLY by
        // the verification above (code, mux stats, probe). An
        // instance is treated as truly dead (crashed:true) only
        // when there is a sign the worker itself is gone:
        //   - the exec() promise itself rejects/throws, or
        //   - exec() returns having produced no log output at all.
        // In those cases the caller restarts the engine and runs
        // the part's FULL fallback chain again on the fresh
        // instance (see extractOnePart), so untried combinations
        // are never skipped.
        async function tryExtractOnce(prepared, method, mapStrategy, startSec, durSec, outName) {
          var args = ['-y'];
          if (prepared.mode === 'chunk') args.push('-protocol_whitelist', 'file,concat');
          var mapArgs = mapArgsFor(mapStrategy);
          if (method === 'A') {
            args.push('-ss', String(startSec), '-ignore_unknown', '-i', prepared.path,
                      '-t', String(durSec), '-threads', '1');
            args = args.concat(mapArgs, ['-c', 'copy', '-avoid_negative_ts', 'make_zero', outName]);
          } else {
            args.push('-ignore_unknown', '-i', prepared.path,
                      '-ss', String(startSec), '-t', String(durSec), '-threads', '1');
            args = args.concat(mapArgs, ['-c', 'copy', '-avoid_negative_ts', 'make_zero', outName]);
          }
          var code = -1, logText = '';
          var execThrew = false;
          logBuffer = [];
          try {
            code = await ffmpeg.exec(args);
          } catch (e) {
            if (cancelled) { logBuffer = null; throw e; }
            // The exec promise itself rejected: the worker is
            // gone, not an ordinary conversion failure.
            execThrew = true;
            code = -1;
          }
          logText = (logBuffer || []).join('\n');
          logBuffer = null;
          lastExtractLogTail = tailLines(logText, 20);
          // NOTE: no check of logText for "Aborted" here — see the
          // comment above. Ordinary failures (non-zero code, with
          // a log explaining why) are just failed attempts: the
          // caller moves on to the next seek method / map strategy
          // / input mode on this same instance.
          if (execThrew) return { ok: false, info: null, crashed: true };
          if (!logText.trim()) {
            // exec returned but produced no log at all: ffmpeg
            // always logs, so silence means the instance is dead.
            return { ok: false, info: null, crashed: true };
          }
          if (code !== 0) return { ok: false, info: null, crashed: false };
          var stats = parseExtractStats(logText);
          var info = null;
          var probeThrew = false;
          try { info = await probeAccessiblePath(outName); } catch (e) {
            if (cancelled) throw e;
            // Same rule for the probe exec: a rejected promise is
            // a dead-instance sign; a probe that merely finds no
            // usable streams is an ordinary failed attempt.
            probeThrew = true;
            info = null;
          }
          if (probeThrew) return { ok: false, info: null, crashed: true };
          var probeDurOk = !!(info && isFinite(info.duration) && info.duration > 0);
          var statsOk = (stats.videoKB != null && stats.videoKB > 0) || (stats.timeSec != null && stats.timeSec > 0);
          return { ok: !!(info && info.video && (probeDurOk || statsOk)), info: info, crashed: false };
        }

        /* ---------------- file selection ---------------- */

        function extOf(name) {
          var m = /\.([A-Za-z0-9]+)$/.exec(name || '');
          return m ? m[1].toLowerCase() : '';
        }

        function selectFile(file) {
          if (!file || busy) return;
          hideError();
          var ext = extOf(file.name);
          if (OK_EXT.indexOf(ext) === -1) {
            // iOS can hand over a TS/MPEG file whose name lost its
            // extension; fall back to the MIME type it reports.
            var typeMap = { 'video/mp2t': 'ts', 'video/mpeg': 'mpg', 'video/x-m2ts': 'm2ts', 'video/vnd.dlna.mpeg-tts': 'ts', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv', 'video/webm': 'webm', 'video/x-msvideo': 'avi', 'video/x-ms-wmv': 'wmv', 'video/x-flv': 'flv', 'video/3gpp': '3gp', 'video/ogg': 'ogv' };
            var inferred = typeMap[(file.type || '').toLowerCase()];
            if (inferred) ext = inferred;
          }
          if (OK_EXT.indexOf(ext) === -1) {
            showError('対応していない形式です: ' + file.name + '\n対応形式: MP4 / MOV / MKV / WEBM / AVI / TS / MPG など動画ファイル全般');
            return;
          }
          cleanupResult();
          cleanupParts();
          if (stagedProbeInput) { deleteFileSafe(inputName); }
          stagedProbeInput = false;
          plan = null;
          probedInfo = null;
          modePicker.classList.add('hidden');
          $('compPanel').classList.add('hidden');
          currentFile = file;
          inputName = 'input.' + ext;
          convBaseName = file.name.replace(/\.[^.]+$/, '');
          outputName = convBaseName + (convMode === 'compress' ? '_compressed.mp4' : '.mp4');

          $('infoName').textContent = file.name;
          $('infoSize').textContent = fmtSize(file.size);
          if (isLargeFile()) {
            $('rowLarge').classList.remove('hidden');
            $('extremeWarn').classList.toggle('hidden', !isExtremeFile());
          } else {
            $('rowLarge').classList.add('hidden');
          }
          $('rowDuration').classList.add('hidden');
          $('rowVideo').classList.add('hidden');
          $('rowAudio').classList.add('hidden');
          $('rowMode').classList.add('hidden');
          probeBtn.classList.remove('hidden');
          probeBtn.disabled = false;
          probeBtn.textContent = 'Analyze';
          convertBtn.classList.add('hidden');
          infoPanel.classList.remove('hidden');
          resultPanel.classList.add('hidden');
          progressPanel.classList.add('hidden');
          // Start (or join) the engine load NOW, in parallel with
          // the user reading the file info — not after they press
          // the probe button.
          ensureEngineLoadingInBackground();
          infoPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }

        // The pick control is a <label for="fileInput">: the browser
        // opens the picker through native label activation, so no JS
        // click forwarding is attached to it (forwarding as well would
        // fire the input twice for one tap). Clicks on the rest of the
        // drop zone still forward below.
        drop.addEventListener('click', function (e) {
          if (e.target === drop || e.target.classList.contains('big') || e.target.classList.contains('small')) fileInput.click();
        });
        fileInput.addEventListener('change', function () {
          if (fileInput.files && fileInput.files[0]) selectFile(fileInput.files[0]);
          fileInput.value = '';
        });
        ['dragenter', 'dragover'].forEach(function (ev) {
          drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('dragging'); });
        });
        ['dragleave', 'drop'].forEach(function (ev) {
          drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('dragging'); });
        });
        drop.addEventListener('drop', function (e) {
          var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
          if (f) selectFile(f);
        });
        window.addEventListener('dragover', function (e) { e.preventDefault(); });
        window.addEventListener('drop', function (e) { e.preventDefault(); });

        /* ---------------- probe ---------------- */

        function parseStreams(logText) {
          var video = null, audio = null, duration = null;
          var dm = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(logText);
          if (dm) duration = (+dm[1]) * 3600 + (+dm[2]) * 60 + (+dm[3]);
          var obm = /bitrate:\s*(\d+)\s*kb\/s/.exec(logText);
          var overallBitrate = obm ? (+obm[1]) * 1000 : 0;
          var rotm = /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(logText) || /rotate\s*:\s*(-?\d+)/.exec(logText);
          var rotation = rotm ? ((Math.round(Math.abs(+rotm[1])) % 360) + 360) % 360 : 0;
          var re = /Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?\s*:\s*(Video|Audio):\s*([A-Za-z0-9_]+)([^\n]*)/g;
          var PROFILES = ['High 4:4:4 Predictive', 'High 4:2:2', 'High 10', 'Constrained Baseline', 'Baseline', 'Main', 'High'];
          var m;
          while ((m = re.exec(logText)) !== null) {
            if (m[1] === 'Video' && !video) {
              var seg = m[0] || '';
              var res = /(\d{2,5})x(\d{2,5})/.exec(seg);
              var profile = '';
              for (var pi = 0; pi < PROFILES.length; pi++) {
                if (seg.indexOf('(' + PROFILES[pi] + ')') !== -1 || seg.indexOf('(' + PROFILES[pi] + ' ') !== -1) { profile = PROFILES[pi]; break; }
              }
              // Color metadata from the pixel-format tuple, e.g.
              // yuv420p(tv, bt709/unknown/unknown, progressive) or
              // yuvj420p(pc, bt470bg/unknown/unknown, progressive).
              // The video editor's export needs it to convert
              // YUV<->RGB with the source's own matrix/range and
              // to tag the output the same way (see edAdjColor).
              var color = { range: '', matrix: '', primaries: '', trc: '' };
              var cm = /\b(?:yuv\w*|gbrp\w*|rgb\w*|bgr\w*)\(([^)]*)\)/.exec(seg);
              if (cm) {
                var toks = cm[1].split(',');
                for (var ti = 0; ti < toks.length; ti++) {
                  var tok = toks[ti].trim();
                  if (tok === 'tv' || tok === 'pc') color.range = tok;
                  else if (tok.indexOf('/') !== -1) {
                    var cp = tok.split('/');
                    if (cp[0] && cp[0] !== 'unknown') color.matrix = cp[0];
                    if (cp[1] && cp[1] !== 'unknown') color.primaries = cp[1];
                    if (cp[2] && cp[2] !== 'unknown') color.trc = cp[2];
                  }
                }
              }
              var fpsm = /(\d+(?:\.\d+)?)\s*fps/.exec(seg) || /(\d+(?:\.\d+)?)\s*tbr/.exec(seg);
              var pfm = /\b(yuvj?\d+p\d*(?:le|be)?|yuvj?\d+p|nv12|nv21|gbrp\d*|rgb\d+|bgr\d+)\b/.exec(seg);
              var vbm = /(\d+)\s*kb\/s/.exec(seg);
              video = { codec: m[2].toLowerCase(), res: res ? res[1] + '×' + res[2] : '',
                w: res ? +res[1] : 0, h: res ? +res[2] : 0,
                fps: fpsm ? +fpsm[1] : 0, pixFmt: pfm ? pfm[1] : '',
                bitrate: vbm ? (+vbm[1]) * 1000 : 0,
                profile: profile, color: color };
            } else if (m[1] === 'Audio' && !audio) {
              var sr = /(\d+)\s*Hz/.exec(m[0] || '');
              var abm = /(\d+)\s*kb\/s/.exec(m[0] || '');
              audio = { codec: m[2].toLowerCase(), sr: sr ? sr[1] + ' Hz' : '', bitrate: abm ? (+abm[1]) * 1000 : 0 };
            }
          }
          return { video: video, audio: audio, duration: duration, rotation: rotation, overallBitrate: overallBitrate };
        }

        // Display dimensions (rotation applied): phone videos are
        // often stored landscape with a 90-degree rotation flag.
        function infoDisplayDims(info) {
          var v = info && info.video;
          if (!v || !v.w || !v.h) return { w: 0, h: 0 };
          var rot = (info && info.rotation) || 0;
          return (rot === 90 || rot === 270) ? { w: v.h, h: v.w } : { w: v.w, h: v.h };
        }

        // Can this video stream be copied into an MP4 that
        // iPhone/Safari will actually decode? H.264 needs an
        // 8-bit 4:2:0 pixel format and a decodable profile
        // (High 10 / 4:2:2 / 4:4:4 must be re-encoded); HEVC
        // copies with the hvc1 tag; MPEG-4 Part 2 does not play
        // in Safari and is re-encoded.
        function videoCopyPlayable(v) {
          if (!v) return false;
          var ok420 = /^(yuvj?420p|nv12|nv21)$/.test(v.pixFmt || '');
          if (v.codec === 'h264') {
            var allowed = ['High', 'Main', 'Baseline', 'Constrained Baseline'];
            return ok420 && allowed.indexOf(v.profile || '') !== -1;
          }
          if (v.codec === 'hevc') return ok420;
          return false;
        }
        function videoCopyAnyCodec(v) {
          return !!v && ['h264', 'hevc', 'mpeg4'].indexOf(v.codec) !== -1;
        }

        // srcName/dstName default to the MEMFS names; conversion of a
        // prepared (mounted / chunked / segment) input rebuilds the plan
        // with the actual paths. The encoding settings themselves are
        // identical for every caller.
        function buildPlan(info, quality, srcName, dstName) {
          var src = srcName || inputName;
          var dst = dstName || 'output.mp4';
          // Every output — single file or segmented part — is an
          // ordinary faststart MP4 so it plays anywhere on its own.
          // Parts are joined afterwards by merging their moov
          // indexes in pure JS (see mergeMp4PartsBlobs below); the
          // media data itself is never re-encoded or copied.
          var movflags = '+faststart';
          var v = info.video, a = info.audio;
          var vCopyPlay = videoCopyPlayable(v);
          var vCopyAny = videoCopyAnyCodec(v);
          var videoCopy = vCopyPlay;
          // Copy mode keeps the old rule (alac audio may stay as-is).
          var audioCopyAny = !a || AUDIO_PLAYABLE.indexOf(a.codec) !== -1;
          var args;
          var modeKey, modeLabel, detail;
          var audioCopy = audioCopyAny;
          // MPEG-TS sources (.ts / .m2ts / .mts, detected from the
          // actual input name — segmented parts pass seg_input.mkv
          // here, whose AAC is already in ASC form, so no filter is
          // added for them): TS timestamps do not start at zero, so
          // copied streams are re-based with -avoid_negative_ts
          // make_zero, and TS AAC is carried as ADTS, which the MP4
          // muxer cannot store as-is — when the AAC stream itself is
          // copied, -bsf:a aac_adtstoasc rewrites only the framing
          // (ADTS header -> AudioSpecificConfig); the audio data is
          // not re-encoded, so the copy stays lossless.
          var srcIsTs = TS_EXT.indexOf(extOf(src)) !== -1;
          function outputArgs(audioWillCopy) {
            // Re-base timestamps for every source (TS does not
            // start at zero; MKV/AVI can carry negative ones),
            // and rewrite TS ADTS AAC framing when copying it.
            var extra = ['-avoid_negative_ts', 'make_zero'];
            if (srcIsTs && audioWillCopy && a && a.codec === 'aac') extra.push('-bsf:a', 'aac_adtstoasc');
            return extra;
          }
          if (videoCopy && audioCopyAny) {
            args = ['-y', '-fflags', '+fastseek', '-i', src, '-c', 'copy'];
            if (v.codec === 'hevc') args.push('-tag:v', 'hvc1');
            args = args.concat(outputArgs(true), ['-movflags', movflags, dst]);
            modeKey = 'copy'; modeLabel = 'ストリームコピー';
            detail = '映像・音声とも再エンコードせずそのままコピーします。<b>完全無劣化で最速</b>です。画質モードは使いません。' +
                     (srcIsTs && a && a.codec === 'aac' ? ' TSのAACはMP4に合わせてフレーミングだけを変換(ADTS→ASC)しますが、音声データ自体は無劣化です。' : '');
          } else if (quality === 'lossless') {
            args = ['-y', '-i', src, '-threads', '1'];
            videoCopy = vCopyAny;
            if (videoCopy) {
              args.push('-c:v', 'copy');
              if (v.codec === 'hevc') args.push('-tag:v', 'hvc1');
            } else {
              args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '0', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1');
            }
            if (a) args.push('-c:a', audioCopyAny ? 'copy' : 'alac');
            args = args.concat(outputArgs(audioCopyAny));
            args.push('-movflags', movflags, dst);
            modeKey = 'lossless';
            modeLabel = videoCopy ? '音声のみロスレス変換(保管用)' : '完全無劣化変換(保管用)';
            detail = '映像: <b>' + (videoCopy ? 'コピー(無劣化)' : 'H.264 ロスレス変換(CRF 0)') + '</b>' +
                     (a ? ' / 音声: <b>' + (audioCopyAny ? 'コピー(無劣化)' : 'ALAC ロスレス変換') + '</b>' : ' / 音声: なし') +
                     '。解像度・フレームレートは変更しません。<b>iPhone標準プレイヤーやこのページのプレビューでは再生できない場合があります。PC等での保管用です。</b>';
          } else {
            // Playable (default): H.264 High profile so iPhone/Safari hardware
            // decoders accept it. superfast (not ultrafast) keeps CABAC on, so
            // x264 actually signals High instead of Constrained Baseline.
            // superfast replaces the old veryfast purely for speed: CRF,
            // profile, pixel format, resolution and frame rate are all
            // unchanged, so the quality spec is identical — only the
            // compression-efficiency / encode-time tradeoff moves.
            audioCopy = !a || AUDIO_COPY_PLAYABLE.indexOf(a.codec) !== -1;
            args = ['-y', '-i', src, '-threads', '1'];
            if (videoCopy) {
              args.push('-c:v', 'copy');
              if (v.codec === 'hevc') args.push('-tag:v', 'hvc1');
            } else {
              args.push('-c:v', 'libx264', '-preset', 'superfast', '-crf', '10', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1');
            }
            if (a) {
              if (audioCopy) args.push('-c:a', 'copy');
              else args.push('-c:a', 'aac', '-b:a', '320k');
            }
            args = args.concat(outputArgs(audioCopy));
            args.push('-movflags', movflags, dst);
            modeKey = 'playable';
            modeLabel = videoCopy ? '音声のみ変換(再生優先)' : '再生優先変換';
            detail = '映像: <b>' + (videoCopy ? 'コピー(無劣化)' : 'H.264 Highプロファイル変換(CRF 10、元素材と判別できない画質)') + '</b>' +
                     (a ? ' / 音声: <b>' + (audioCopy ? 'コピー(無劣化)' : 'AAC 320kbps 変換') + '</b>' : ' / 音声: なし') +
                     '。解像度・フレームレートは変更しません。iPhone標準プレイヤーとこのページのプレビューで再生できます。';
          }
          return {
            videoCodec: v.codec, audioCodec: a ? a.codec : null,
            videoCopy: videoCopy, audioCopy: audioCopy,
            duration: info.duration, args: args,
            modeKey: modeKey, modeLabel: modeLabel, detail: detail,
            quality: modeKey === 'copy' ? 'copy' : (quality === 'lossless' ? 'lossless' : 'playable')
          };
        }

        /* ============================================================
           Compression mode (動画圧縮): re-encode to a smaller
           iPhone-playable MP4 with detailed, user-chosen settings
           and a live size estimate. Two control styles:
           quality (CRF + resolution/fps/audio) and target size
           (two-pass ABR that lands on the requested bytes).
           ============================================================ */
        var convMode = 'convert'; // 'convert' | 'compress'
        var convBaseName = 'output';
        var COMP_PRESETS = {
          high: { label: '高画質', res: 'orig', crf: 20, audio: '192' },
          balance: { label: 'バランス', res: '1080', crf: 24, audio: '128' },
          light: { label: '軽量', res: '720', crf: 28, audio: '96' },
          lightest: { label: '最軽量', res: '480', crf: 32, audio: '64' },
          custom: { label: 'カスタム' }
        };
        var compSettings = { preset: 'balance', res: '1080', crf: 24, fps: 0, audio: '128', speed: 'superfast', targetMode: false, targetPct: 50, targetMB: 0 };
        function compOutDims(info) {
          var d = infoDisplayDims(info);
          if (!d.w || !d.h) return { w: 0, h: 0 };
          if (compSettings.res === 'orig') return { w: d.w, h: d.h };
          var H = parseInt(compSettings.res, 10);
          if (Math.min(d.w, d.h) <= H) return { w: d.w, h: d.h };
          var ow, oh;
          if (d.w >= d.h) { oh = H; ow = Math.round(d.w * H / d.h / 2) * 2; }
          else { ow = H; oh = Math.round(d.h * H / d.w / 2) * 2; }
          return { w: ow, h: oh };
        }
        function compAudioBps(info) {
          if (!info.audio || compSettings.audio === 'none') return 0;
          if (compSettings.audio === 'orig') return info.audio.bitrate || 128000;
          return parseInt(compSettings.audio, 10) * 1000;
        }
        // Size estimate. CRF bitrate is content-dependent, so the
        // estimate uses a bits-per-pixel model (0.10 bpp at CRF 23,
        // halving every +6 CRF, preset efficiency factor) capped
        // by the source bitrate, and is shown as a range. Target
        // mode is exact by construction (two-pass ABR).
        function compEstimate(info) {
          var dur = info.duration || 0;
          var dims = compOutDims(info);
          var fps = compSettings.fps > 0 ? compSettings.fps : (info.video.fps || 30);
          var aBps = compAudioBps(info);
          var est = null, low = null, high = null, target = null;
          if (compSettings.targetMode) {
            target = compSettings.targetMB > 0 ? compSettings.targetMB * 1024 * 1024
              : (currentFile ? currentFile.size * compSettings.targetPct / 100 : 0);
            est = target; low = target * 0.95; high = target * 1.05;
          } else if (dur > 0 && dims.w > 0) {
            var bpp = 0.11 * Math.pow(2, (23 - compSettings.crf) / 6);
            var factor = compSettings.speed === 'medium' ? 1.0 : (compSettings.speed === 'veryfast' ? 1.06 : 1.12);
            var vBps = dims.w * dims.h * fps * bpp * factor;
            var srcVBps = info.video.bitrate || (info.overallBitrate ? Math.max(0, info.overallBitrate - aBps) : 0);
            if (srcVBps > 0) vBps = Math.min(vBps, srcVBps * 1.02);
            est = (vBps + aBps) * dur / 8;
            low = est * 0.6; high = est * 1.65;
          }
          return { est: est, low: low, high: high, target: target, dims: dims, fps: fps, aBps: aBps };
        }
        function buildCompressPlan(info, srcName, dstName) {
          var src = srcName || inputName;
          var dst = dstName || 'output.mp4';
          var a = info.audio;
          var dims = compOutDims(info);
          var vf = [];
          if (compSettings.fps > 0) vf.push('fps=' + compSettings.fps);
          if (compSettings.res !== 'orig') {
            var H = parseInt(compSettings.res, 10);
            var d = infoDisplayDims(info);
            if (d.w && d.h) { if (Math.min(d.w, d.h) > H) vf.push('scale=' + dims.w + ':' + dims.h); }
            else vf.push("scale=w='if(gte(iw,ih),-2,min(iw," + H + "))':h='if(gte(iw,ih),min(ih," + H + "),-2)'");
          }
          var audioArgs = [], audioCopy = false;
          if (compSettings.audio === 'none') audioArgs = ['-an'];
          else if (a) {
            if (compSettings.audio === 'orig' && (a.codec === 'aac' || a.codec === 'mp3')) { audioArgs = ['-c:a', 'copy']; audioCopy = true; }
            else audioArgs = ['-c:a', 'aac', '-b:a', (compSettings.audio === 'orig' ? '192' : compSettings.audio) + 'k'];
          }
          var est = compEstimate(info);
          var passes = null, args;
          var base = ['-y', '-i', src];
          if (vf.length) base.push('-vf', vf.join(','));
          if (compSettings.targetMode && info.duration > 0 && est.target > 0) {
            var vBps = Math.max(60000, Math.floor(est.target * 8 / info.duration) - est.aBps);
            var common = base.concat(['-c:v', 'libx264', '-preset', compSettings.speed, '-b:v', String(vBps), '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1']);
            passes = [
              common.concat(['-pass', '1', '-passlogfile', 'vipi-pass', '-an', '-f', 'null', 'vipi-null.out']),
              common.concat(['-pass', '2', '-passlogfile', 'vipi-pass'], audioArgs, ['-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', dst])
            ];
            args = passes[1];
          } else {
            args = base.concat(['-c:v', 'libx264', '-preset', compSettings.speed, '-crf', String(compSettings.crf), '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1'], audioArgs, ['-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', dst]);
          }
          var presetLabel = COMP_PRESETS[compSettings.preset] ? COMP_PRESETS[compSettings.preset].label : 'カスタム';
          var detail = '映像: <b>H.264 ' + (compSettings.targetMode ? '目標容量 ' + fmtSize(est.target) + '（2パス）' : 'CRF ' + compSettings.crf) + '</b>' +
            ' / 解像度: <b>' + (dims.w ? dims.w + '×' + dims.h : '元のまま') + '</b>' +
            (a ? ' / 音声: <b>' + (compSettings.audio === 'none' ? 'なし' : (audioCopy ? 'コピー' : 'AAC ' + (compSettings.audio === 'orig' ? '192' : compSettings.audio) + 'kbps')) + '</b>' : ' / 音声: なし') +
            '。出力は iPhone で再生できる MP4 です。';
          return {
            videoCodec: info.video.codec, audioCodec: a ? a.codec : null,
            videoCopy: false, audioCopy: audioCopy,
            duration: info.duration, args: args, passes: passes,
            modeKey: 'compress', modeLabel: '圧縮（' + presetLabel + '）', detail: detail,
            quality: 'compress',
            estBytes: est.est, estLow: est.low, estHigh: est.high, targetBytes: est.target
          };
        }
        function buildCurrentPlan(info, srcName, dstName) {
          if (convMode === 'compress') return buildCompressPlan(info, srcName, dstName);
          return buildPlan(info, qualitySelect.value, srcName, dstName);
        }
        // Run a plan's exec passes in order (1 normally, 2 for
        // target-size compression). Resolves with the first
        // non-zero code, or 0. Passlog files are cleaned up.
        var planPassLabel = '';
        function execPlanPasses(pl) {
          var list = (pl && pl.passes && pl.passes.length) ? pl.passes : [pl.args];
          var i = 0;
          function next() {
            if (i >= list.length) { planPassLabel = ''; return Promise.resolve(0); }
            planPassLabel = list.length > 1 ? ('パス ' + (i + 1) + '/' + list.length) : '';
            return ffmpeg.exec(list[i]).then(function (code) {
              i++;
              if (code !== 0) { planPassLabel = ''; return code; }
              return next();
            });
          }
          return next().then(function (code) {
            deleteFileSafe('vipi-pass-0.log');
            deleteFileSafe('vipi-pass-0.log.mbtree');
            deleteFileSafe('vipi-null.out');
            return code;
          });
        }
        function renderSizeCompare(outBytes) {
          var show = convMode === 'compress' && !!currentFile;
          $('rowInSize').classList.toggle('hidden', !show);
          $('rowReduction').classList.toggle('hidden', !show);
          if (!show) return;
          $('inSize').textContent = fmtSize(currentFile.size);
          var red = Math.round((1 - outBytes / currentFile.size) * 100);
          $('outReduction').textContent = red > 0
            ? '約 ' + red + '% 削減（' + fmtSize(currentFile.size) + ' → ' + fmtSize(outBytes) + '）'
            : '削減なし（' + fmtSize(currentFile.size) + ' → ' + fmtSize(outBytes) + '）';
        }

        function qualityNoteText(quality) {
          if (quality === 'lossless') {
            return '完全無劣化(保管用): 映像は H.264 ロスレス(CRF 0)、音声は ALAC で変換します。ただし出力は High 4:4:4 プロファイルになるため、iPhone標準プレイヤーやこのページのプレビューでは再生できない場合があります。PC等での保管用です。';
          }
          return '再生優先(推奨): 映像は H.264 Highプロファイル(CRF 10)、音声は AAC 320kbps(元がAAC/MP3ならコピー)で変換します。元素材と判別できない画質(実測 SSIM 0.999)のまま、iPhoneで確実に再生できます。';
        }

        function renderPlan() {
          if (!probedInfo || !plan) return;
          var info = probedInfo;
          if (info.duration) {
            $('infoDuration').textContent = fmtDuration(info.duration);
            $('rowDuration').classList.remove('hidden');
          }
          $('infoVideo').textContent = info.video.codec + (info.video.profile ? ' (' + info.video.profile + ')' : '') + (info.video.res ? '  ' + info.video.res : '');
          chip($('infoVideoPlan'), plan.videoCopy, plan.videoCopy ? 'コピー可' : '変換が必要');
          $('rowVideo').classList.remove('hidden');
          if (info.audio) {
            $('infoAudio').textContent = info.audio.codec + (info.audio.sr ? '  ' + info.audio.sr : '');
            chip($('infoAudioPlan'), plan.audioCopy, plan.audioCopy ? 'コピー可' : '変換が必要');
          } else {
            $('infoAudio').textContent = '音声なし';
            $('infoAudioPlan').innerHTML = '';
          }
          $('rowAudio').classList.remove('hidden');
          var modeEl = $('infoMode');
          modeEl.innerHTML = '';
          var c = document.createElement('span');
          c.className = 'chip ' + (plan.modeKey === 'copy' ? 'chip-copy' : (plan.modeKey === 'compress' ? 'chip-compress' : 'chip-lossless'));
          c.textContent = plan.modeLabel;
          modeEl.appendChild(c);
          $('infoModeDetail').innerHTML = plan.detail;
          $('rowMode').classList.remove('hidden');
          qualityNote.textContent = qualityNoteText(qualitySelect.value);
          modePicker.classList.toggle('hidden', convMode !== 'convert');
          $('compPanel').classList.toggle('hidden', convMode !== 'compress');
          if (convMode === 'compress') renderCompEstimate();
        }

        function renderCompEstimate() {
          if (!probedInfo || !currentFile) return;
          var est = compEstimate(probedInfo);
          var inSize = currentFile.size;
          $('compEstIn').textContent = fmtSize(inSize) + (probedInfo.duration ? ' / ' + fmtDuration(probedInfo.duration) : '');
          $('compBarIn').style.width = '100%';
          if (est.est == null || !(est.est > 0)) {
            $('compEstOut').textContent = '見積もり不可';
            $('compBarOut').style.width = '0%';
            $('compEstNote').textContent = '長さが取得できないため、容量の目安を表示できません。';
            return;
          }
          var pct = Math.max(0, Math.min(100, est.est / inSize * 100));
          $('compBarOut').style.width = pct.toFixed(1) + '%';
          $('compBarOut').classList.toggle('over', est.est >= inSize);
          $('compEstOut').textContent = compSettings.targetMode
            ? '約 ' + fmtSize(est.est)
            : '約 ' + fmtSize(est.low) + ' 〜 ' + fmtSize(est.high);
          var red = Math.round((1 - est.est / inSize) * 100);
          $('compEstNote').textContent = est.est >= inSize
            ? '元のファイルより大きくなる可能性があります。画質を下げるか、解像度を下げてください。'
            : '約 ' + red + '% 削減の見込みです（映像の内容により前後します）。' + (est.dims.w ? ' 出力解像度 ' + est.dims.w + '×' + est.dims.h + '。' : '');
        }

        function setConvMode(m) {
          convMode = m;
          $('modeConvertBtn').classList.toggle('active', m === 'convert');
          $('modeCompressBtn').classList.toggle('active', m === 'compress');
          $('modeConvertBtn').setAttribute('aria-pressed', m === 'convert' ? 'true' : 'false');
          $('modeCompressBtn').setAttribute('aria-pressed', m === 'compress' ? 'true' : 'false');
          outputName = convBaseName + (m === 'compress' ? '_compressed.mp4' : '.mp4');
          convertBtn.innerHTML = m === 'compress' ? 'Compress <small>圧縮</small>' : 'Convert <small>変換</small>';
          if (probedInfo && !busy) { plan = buildCurrentPlan(probedInfo); renderPlan(); }
        }
        $('modeConvertBtn').addEventListener('click', function () { setConvMode('convert'); });
        $('modeCompressBtn').addEventListener('click', function () { setConvMode('compress'); });
        function compSyncControls() {
          $('compRes').value = compSettings.res;
          $('compFps').value = String(compSettings.fps);
          $('compAudio').value = compSettings.audio;
          $('compSpeed').value = compSettings.speed;
          $('compCrf').value = String(compSettings.crf);
          $('compCrfVal').textContent = 'CRF ' + compSettings.crf;
          $('compTargetOn').checked = compSettings.targetMode;
          $('compTargetBox').classList.toggle('hidden', !compSettings.targetMode);
          $('compTargetMB').value = compSettings.targetMB > 0 ? String(compSettings.targetMB) : '';
          var chips = document.querySelectorAll('[data-comp-preset]');
          for (var i = 0; i < chips.length; i++) chips[i].classList.toggle('active', chips[i].getAttribute('data-comp-preset') === compSettings.preset);
          var pcts = document.querySelectorAll('[data-comp-pct]');
          for (var j = 0; j < pcts.length; j++) pcts[j].classList.toggle('active', !(compSettings.targetMB > 0) && parseInt(pcts[j].getAttribute('data-comp-pct'), 10) === compSettings.targetPct);
        }
        function compChanged() {
          compSyncControls();
          if (probedInfo && !busy) { plan = buildCurrentPlan(probedInfo); renderPlan(); }
        }
        document.querySelectorAll('[data-comp-preset]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var key = btn.getAttribute('data-comp-preset');
            compSettings.preset = key;
            var p = COMP_PRESETS[key];
            if (p && key !== 'custom') { compSettings.res = p.res; compSettings.crf = p.crf; compSettings.audio = p.audio; compSettings.fps = 0; }
            compChanged();
          });
        });
        $('compRes').addEventListener('change', function () { compSettings.preset = 'custom'; compSettings.res = this.value; compChanged(); });
        $('compFps').addEventListener('change', function () { compSettings.preset = 'custom'; compSettings.fps = parseInt(this.value, 10) || 0; compChanged(); });
        $('compAudio').addEventListener('change', function () { compSettings.preset = 'custom'; compSettings.audio = this.value; compChanged(); });
        $('compSpeed').addEventListener('change', function () { compSettings.preset = 'custom'; compSettings.speed = this.value; compChanged(); });
        $('compCrf').addEventListener('input', function () { compSettings.preset = 'custom'; compSettings.crf = parseInt(this.value, 10) || 24; compChanged(); });
        $('compTargetOn').addEventListener('change', function () { compSettings.targetMode = this.checked; compChanged(); });
        document.querySelectorAll('[data-comp-pct]').forEach(function (btn) {
          btn.addEventListener('click', function () { compSettings.targetPct = parseInt(btn.getAttribute('data-comp-pct'), 10) || 50; compSettings.targetMB = 0; compChanged(); });
        });
        $('compTargetMB').addEventListener('input', function () { compSettings.targetMB = parseInt(this.value, 10) || 0; compChanged(); });

        qualitySelect.addEventListener('change', function () {
          if (!probedInfo || busy) return;
          plan = buildCurrentPlan(probedInfo);
          renderPlan();
        });

        function chip(el, isCopy, text) {
          el.innerHTML = '';
          var s = document.createElement('span');
          s.className = 'chip ' + (isCopy ? 'chip-copy' : 'chip-lossless');
          s.textContent = text;
          el.appendChild(s);
        }

        probeBtn.addEventListener('click', function () {
          if (!currentFile || busy) return;
          hideError();
          busy = true; cancelled = false;
          probeBtn.disabled = true;
          progressPanel.classList.remove('hidden');
          progressTitle.textContent = '解析中…';
          barFill.style.width = '0%';
          statusText.textContent = '準備中…';
          statusSub.textContent = '';
          progressPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

          // Probe reads ONLY a head slice (first 16MB) of the file. The
          // codecs of an MPEG-PS stream are declared at its head, so this
          // is enough to plan the conversion, and a large file can no
          // longer exhaust memory at this stage. The whole file is not
          // read here — that is deferred to conversion, and even then it
          // is loaded lazily (mount / chunks), never all at once.
          // Small file (<= head slice): probe under the REAL input
          // name. The slice IS the whole file then, so conversion
          // can reuse these exact FS bytes (stagedProbeInput)
          // instead of reading and writing the file a second time.
          // Large files keep the throwaway probe name + head slice.
          var probeName = (currentFile.size <= HEAD_PROBE_BYTES) ? inputName : ('probe.' + extOf(currentFile.name));
          loadFFmpeg(function (t, r) {
              statusText.textContent = t + (r != null && r < 1 ? ' ' + Math.round(r * 100) + '%' : '');
              if (r != null) barFill.style.width = (r * 100).toFixed(1) + '%';
            })
            .then(function () {
              checkCancelled();
              statusText.textContent = 'ファイルの先頭だけを読み込んでいます…';
              var head = currentFile.slice(0, Math.min(currentFile.size, HEAD_PROBE_BYTES));
              return sliceToUint8Array(head).then(function (data) {
                head = null;
                return ffmpeg.writeFile(probeName, data).then(function () { data = null; });
              });
            })
            .then(function () {
              checkCancelled();
              statusText.textContent = 'コーデックを判定しています…';
              return probeAccessiblePath(probeName);
            })
            .then(function (info) {
              if (probeName === inputName) {
                // Whole file already staged for conversion: keep it.
                stagedProbeInput = true;
                return info;
              }
              // Free the probe slice from the virtual FS right away.
              return deleteFileSafe(probeName).then(function () { return info; });
            })
            .then(function (info) {
              // Head-slice limits: an MP4/MOV whose moov atom sits
              // at the end yields no streams from a head slice,
              // and a large file's duration cannot be measured
              // from a slice. Mount the file zero-copy and probe
              // it whole in those cases (the mount is released
              // again; conversion re-prepares its own input).
              var needFull = !info.video || (currentFile.size > HEAD_PROBE_BYTES && !info.duration);
              if (!needFull) return info;
              statusText.textContent = 'ファイル全体を確認しています…';
              return prepareInputPreferWorkerFS().then(function (prepared) {
                return probeAccessiblePath(prepared.path).then(function (full) {
                  return cleanupPreparedInput().then(function () {
                    return (full && full.video) ? full : info;
                  });
                });
              }).catch(function () {
                return cleanupPreparedInput().then(function () { return info; });
              });
            })
            .then(function (info) {
              if (!info.video) {
                throw new Error('映像ストリームが見つかりませんでした。対応していないファイルの可能性があります。');
              }
              probedInfo = info;
              plan = buildCurrentPlan(info);
              renderPlan();

              probeBtn.classList.add('hidden');
              convertBtn.classList.remove('hidden');
              progressPanel.classList.add('hidden');
              busy = false;
            })
            .catch(function (err) {
              logBuffer = null;
              stagedProbeInput = false;
              deleteFileSafe(probeName);
              busy = false;
              probeBtn.disabled = false;
              probeBtn.textContent = 'Retry';
              progressPanel.classList.add('hidden');
              if (!cancelled && !(err && err.message === '__cancelled__')) {
                showError('解析に失敗しました。\n' + (err && err.message ? err.message : err));
              }
            });
        });

        /* ---------------- convert ---------------- */

        function startTimer() {
          startTime = Date.now();
          timerId = setInterval(function () {
            if (busy) {
              var el = $('statusSub');
              // keep progress sub-line if it has stream info; append elapsed on title side
              progressTitle.textContent = (segmenting ? (convMode === 'compress' ? '分割圧縮中…' : '分割変換中…') : (plan && plan.modeKey === 'copy' ? 'コピー中…' : (plan && plan.modeKey === 'compress' ? '圧縮中…' : '変換中…'))) + '(経過 ' + fmtElapsed(Date.now() - startTime) + ')';
            }
          }, 1000);
        }
        function stopTimer() { if (timerId) { clearInterval(timerId); timerId = null; } }

        // Post-conversion verification: never show "success" for an output
        // that is empty, has no video stream, or (in playable mode) carries
        // an H.264 profile iPhone/Safari cannot decode.
        function verifyOutput() { return verifyOutputFile('output.mp4'); }

        function verifyOutputFile(outName) {
          statusText.textContent = '出力ファイルを検証しています…';
          logBuffer = [];
          return ffmpeg.exec(['-i', outName]).then(function () {
            var text = (logBuffer || []).join('\n');
            logBuffer = null;
            var info = parseStreams(text);
            if (!info.video) {
              throw new Error('検証に失敗したため「成功」にはしませんでした: 出力ファイルに映像ストリームが見つかりませんでした。別の画質モードで試すか、短いファイルで試してください。');
            }
            if (plan && (plan.quality === 'playable' || plan.quality === 'compress') && info.video.codec === 'h264') {
              var allowed = ['High', 'Main', 'Baseline', 'Constrained Baseline'];
              if (allowed.indexOf(info.video.profile || '') === -1) {
                throw new Error('検証に失敗したため「成功」にはしませんでした: 出力映像のプロファイルが「' + (info.video.profile || '不明') + '」で、iPhoneで再生できない可能性があります。素材の映像がコピーされた場合は、コピー元自体が再生非対応プロファイルの可能性があります。');
              }
            }
            return info;
          });
        }

        convertBtn.addEventListener('click', function () {
          if (!plan || busy) return;
          // Copy mode (lossless remux) always tries the single-pass
          // path first, even for large files: with a WORKERFS mount
          // it streams from disk and never segments. Segmentation is
          // now only the fallback — for re-encode modes, and for a
          // copy whose single pass fails (see the catch below).
          if (isLargeFile() && !(plan && plan.modeKey === 'copy')) { runSegmentedConvert(); return; }
          hideError();
          busy = true; cancelled = false;
          convertBtn.disabled = true;
          resultPanel.classList.add('hidden');
          progressPanel.classList.remove('hidden');
          progressTitle.textContent = plan.modeKey === 'copy' ? 'コピー中…' : (plan.modeKey === 'compress' ? '圧縮中…' : '変換中…');
          barFill.style.width = '0%';
          statusText.textContent = plan.modeKey === 'copy' ? 'コピーしています…' : (plan.modeKey === 'compress' ? '圧縮しています…' : '変換しています…');
          statusSub.textContent = '';
          progressPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          startTimer();

          var verifiedInfo = null;
          // The input is loaded only now, at conversion start (the probe
          // used just a head slice and left nothing in the virtual FS).
          // Small files are written whole here; that is the one place a
          // full read still happens, bounded by LARGE_THRESHOLD.
          loadFFmpeg(function (t, r) {
              statusText.textContent = t + (r != null && r < 1 ? ' ' + Math.round(r * 100) + '%' : '');
            })
            .then(function () {
              checkCancelled();
              statusText.textContent = 'ファイルを読み込んでいます…';
              return (plan && plan.modeKey === 'copy') ? prepareInputPreferWorkerFS() : prepareInput();
            })
            .then(function (prepared) {
              checkCancelled();
              plan = buildCurrentPlan(probedInfo, prepared.path, 'output.mp4');
              statusText.textContent = plan.modeKey === 'copy' ? 'コピーしています…' : (plan.modeKey === 'compress' ? '圧縮しています…' : '変換しています…');
              return execPlanPasses(plan);
            })
            .then(function (code) {
              if (cancelled) return undefined;
              if (code !== 0) throw new Error('FFmpeg がエラーで終了しました(コード ' + code + ')。メモリ不足の可能性があります。');
              return verifyOutput();
            })
            .then(function (info) {
              if (cancelled) return undefined;
              verifiedInfo = info;
              statusText.textContent = '出力を読み込んでいます…';
              return ffmpeg.readFile('output.mp4');
            })
            .then(function (data) {
              if (cancelled || !data) return;
              // Copy into a plain Uint8Array first: the readFile result may
              // view wasm memory, and a Blob over that buffer can end up
              // empty/corrupt in in-app browsers.
              var srcBytes = data instanceof Uint8Array ? data : new Uint8Array(data);
              var plainCopy = new Uint8Array(srcBytes.length);
              plainCopy.set(srcBytes);
              resultBlob = new Blob([plainCopy], { type: 'video/mp4' });
              if (resultBlob.size === 0) throw new Error('出力ファイルが空でした。検証に失敗したため「成功」にはしませんでした。');
              // Free the virtual FS immediately so no memory carries over.
              deleteFileSafe('output.mp4');
              cleanupPreparedInput();
              cleanupResult(true);
              resultURL = URL.createObjectURL(resultBlob);
              previewError.classList.add('hidden');
              setupResultPreview(resultBlob.size);
              downloadBtn.href = resultURL;
              downloadBtn.setAttribute('download', outputName);
              $('outName').textContent = outputName;
              $('outSize').textContent = fmtSize(resultBlob.size);
              renderSizeCompare(resultBlob.size);
              $('outMode').textContent = plan.modeLabel;
              $('outVerify').textContent = '合格 — 映像 ' + verifiedInfo.video.codec + (verifiedInfo.video.profile ? ' (' + verifiedInfo.video.profile + ')' : '') + (verifiedInfo.video.res ? ' ' + verifiedInfo.video.res : '');
              $('outTime').textContent = fmtElapsed(Date.now() - startTime);
              // Size-based save layout: over 500MB the share
              // button is not shown at all (it crashes iOS);
              // download becomes the primary save path.
              applySingleSaveLayout(resultBlob.size);
              barFill.style.width = '100%';
              statusText.textContent = '完了しました';
              progressPanel.classList.add('hidden');
              resultPanel.classList.remove('hidden');
              resultPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
              busy = false;
              convertBtn.disabled = false;
              // Insurance: stash the result in OPFS so a crash
              // at save time no longer loses it (best-effort,
              // streamed, never blocks or fails the result).
              scheduleBackupToOpfs();
            })
            .catch(function (err) {
              logBuffer = null;
              if (!cancelled && !(err && err.message === '__cancelled__') && isLargeFile() && plan && plan.modeKey === 'copy' && !segmentedFallbackPending) {
                // The single-pass remux of a large file failed
                // (typically memory: the output read-back is the
                // peak). Fall back to the segmented path, which
                // never holds the whole file, instead of erroring.
                segmentedFallbackPending = true;
                stopTimer();
                busy = false;
                convertBtn.disabled = false;
                deleteFileSafe('output.mp4');
                cleanupPreparedInput().then(function () {
                  runSegmentedConvert();
                });
                return;
              }
              busy = false;
              convertBtn.disabled = false;
              cleanupPreparedInput();
              deleteFileSafe('output.mp4');
              progressPanel.classList.add('hidden');
              resultPanel.classList.add('hidden');
              if (!cancelled && !(err && err.message === '__cancelled__')) {
                showError('変換に失敗しました。\n' + (err && err.message ? err.message : err));
              }
            })
            .then(function () { if (!segmentedFallbackPending) stopTimer(); });
        });

        /* ---------------- segmented conversion (large files) ----------------
           The input file is never read as a whole. The engine is
           started ONCE and the input is prepared ONCE (WORKERFS mount
           — no copy at all — or 32MB chunk files read via the concat
           protocol); both stay in place for the whole run. For each
           part, in order: extract just that part with -ss/-t + stream
           copy, convert it with exactly the same settings as the
           single-file path, read it out to a Blob, and delete its FS
           files so the freed space is reused by the next part. Only
           one part ever exists in the virtual FS. The engine is
           restarted ONLY when an instance is truly dead — an exec
           promise rejected, or an exec returned with no log output
           at all (an "Aborted()" line inside a log is an ordinary
           failure in ffmpeg.wasm, NOT a crash, and never triggers
           a restart); the failed part (not the whole run) is then
           retried on the fresh instance, with its full extraction
           fallback chain re-run so no combination is skipped. If neither lazy method works on this
           device, the run stops with a short message — it never falls
           back to a whole-file read. Part extraction itself runs a
           fallback chain (see extractOnePart inside): input seek
           first, output seek second, and — while no method has
           succeeded yet — the other lazy input mode, because a
           mounted / concatenated input cannot always seek and an
           input-seek stream copy can then silently come back empty
           instead of erroring. Each part is an ordinary faststart
           MP4 that plays on its own. Afterwards the parts are
           joined into ONE MP4 at any total size by merging their
           moov indexes in pure JS (see mergeMp4PartsBlobs below):
           only the indexes are read and rebuilt, the mdat bodies
           are referenced as Blob slices, so joining a 1.6GB set
           of parts uses only a few MB of memory and never touches
           the engine's virtual FS. If joining fails, the parts
           are delivered separately as before. */

        async function runSegmentedConvert() {
          hideError();
          segmentedFallbackPending = false;
          busy = true; cancelled = false; segmenting = true;
          convertBtn.disabled = true;
          cleanupResult();
          cleanupParts();
          extractMethod = null;
          extractMap = null;
          inputModeLock = null;
          lastExtractLogTail = '';
          resultPanel.classList.add('hidden');
          progressPanel.classList.remove('hidden');
          progressTitle.textContent = '分割変換中…';
          barFill.style.width = '0%';
          statusText.textContent = '準備中…';
          statusSub.textContent = isExtremeFile() ? 'このサイズはこの端末では変換できない可能性があります' : '';
          progressPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          startTimer();

          // The extraction intermediate MUST be Matroska (.mkv), never
          // the source extension: writing a .mpg intermediate selects
          // the MPEG-PS muxer, which only accepts mp1/mp2/mp3/pcm_dvd/
          // pcm_s16be/ac3/dts audio — any other audio codec (e.g. AAC)
          // makes the header write fail with "Unsupported audio codec
          // … Invalid argument" and the extraction aborts. Matroska
          // accepts essentially any codec, and the segment is a stream
          // copy, so it stays lossless either way. The conversion plan
          // is decided by codec, not container, so the .mkv segment
          // feeds the normal conversion unchanged.
          var segInName = 'seg_input.mkv';
          var partOutName = 'part_output.mp4';
          var base = currentFile.name.replace(/\.[^.]+$/, '');
          var segTime = segmentTimeForSize(currentFile.size);
          var totalParts = 0;      // 0 = unknown until a full probe succeeds
          var probedFull = false;

          // Extraction fallback chain for one part. Method A (input
          // seek, the original method) is tried first, then method B
          // (output seek). Inside each seek method, the map
          // strategies M1 (all streams) → M2 (video + all audio) →
          // M3 (first video + first audio) are tried in order: a
          // stream the Matroska muxer cannot store fails the header
          // write instantly, so falling through to the next strategy
          // on the same part costs almost nothing, and dropping
          // subtitle/data streams loses nothing the final MP4 could
          // have carried. While no seek-method / map / input-mode
          // combination has succeeded yet, a full failure also
          // switches the lazy input mode (WORKERFS ⇄ chunked concat)
          // and retries there. The first combination that succeeds
          // is locked in and reused for every later part — detection
          // is not repeated per part. Returns the prepared input on
          // success, or null when every combination came back empty;
          // that, and only that, is the end-of-file signal, so a
          // duration estimate that disagrees with the real file
          // length can never truncate the output early.
          //
          // True-crash handling: tryExtractOnce reports crashed:true
          // ONLY for a dead instance (exec promise rejected, or no
          // log output at all) — never for an ordinary failure whose
          // log happens to end with "Aborted()". When a true crash
          // does happen, this function does NOT abandon the chain:
          // it restarts the engine and runs this part's FULL
          // fallback chain again on the fresh instance (every seek
          // method × map strategy × input mode, from the start),
          // so combinations not yet tried (M2/M3, method B, the
          // other input mode) are never skipped. Only when the
          // full chain has also been run on fresh instances and
          // crashes keep happening (2 restarts) does it signal
          // __engine_crashed__ to the part loop.
          async function extractOnePart(partIndex, startSec, outName) {
            var methods = extractMethod ? [extractMethod, extractMethod === 'A' ? 'B' : 'A'] : ['A', 'B'];
            var maps = extractMap ? [extractMap, 'M1', 'M2', 'M3'].filter(function (v, i, a) { return a.indexOf(v) === i; }) : ['M1', 'M2', 'M3'];
            var modes = inputModeLock ? [inputModeLock] : ['workerfs', 'chunk'];
            for (var crashPass = 0; ; crashPass++) {
              var anyPrepared = false;
              var crashedDuringPass = false;
              for (var mi = 0; mi < modes.length; mi++) {
                if (crashedDuringPass) break;
                var prepared;
                // Reuse the input prepared for earlier parts: the
                // WORKERFS mount / chunk files stay in place for the
                // whole run and are NOT re-prepared per part. (After
                // a crash restart preparedInput is null, so the input
                // is re-prepared on the fresh instance.)
                if (preparedInput && preparedInput.mode === modes[mi]) {
                  prepared = preparedInput;
                } else {
                  try {
                    prepared = await prepareInput(modes[mi]);
                  } catch (e) {
                    if (cancelled) throw e;
                    continue; // this input mode is unusable on this device; try the other
                  }
                }
                anyPrepared = true;
                checkCancelled();

                // Once per run, measure the duration through the
                // prepared input (a mount / concat probe reads no bytes
                // into JS) to size the parts by bitrate and count them.
                // If it cannot be measured, the loop simply runs until
                // an extraction comes back empty — planning never
                // depends on the duration.
                if (!probedFull) {
                  probedFull = true;
                  try {
                    var fullInfo = await probeAccessiblePath(prepared.path, (prepared.mode === 'chunk') ? ['-protocol_whitelist', 'file,concat'] : null);
                    checkCancelled();
                    if (fullInfo && isFinite(fullInfo.duration) && fullInfo.duration > 0) {
                      var bytesPerSec = currentFile.size / fullInfo.duration;
                      if (bytesPerSec > 0) {
                        var targetSec = Math.floor((64 * 1024 * 1024) / bytesPerSec);
                        segTime = Math.max(30, Math.min(300, targetSec));
                      }
                      totalParts = Math.max(1, Math.ceil(fullInfo.duration / segTime));
                      segState = { index: partIndex, count: (totalParts > partIndex) ? totalParts : 0 };
                    }
                  } catch (e) {
                    if (cancelled) throw e;
                    // Duration stays unknown; extraction decides the end.
                  }
                }

                for (var si = 0; si < methods.length; si++) {
                  if (crashedDuringPass) break;
                  for (var ki = 0; ki < maps.length; ki++) {
                    if (mi > 0 || si > 0 || ki > 0 || crashPass > 0) {
                      statusText.textContent = 'パート ' + (partIndex + 1) + ' の取り出しを別の方式で再試行しています…';
                    }
                    var attempt = await tryExtractOnce(prepared, methods[si], maps[ki], startSec, segTime, outName);
                    checkCancelled();
                    if (attempt.crashed) {
                      // Truly dead instance (see tryExtractOnce):
                      // stop this pass — running more combos on a
                      // corpse is pointless — but do NOT throw away
                      // the untried combos. The crashPass loop below
                      // restarts the engine and re-runs the whole
                      // chain, including everything not yet tried.
                      crashedDuringPass = true;
                      break;
                    }
                    if (attempt.ok) {
                      extractMethod = methods[si];
                      extractMap = maps[ki];
                      inputModeLock = modes[mi];
                      return prepared;
                    }
                    await deleteFileSafe(outName);
                  }
                }
                if (crashedDuringPass) break;
                // Both seek methods failed on this input mode: release
                // it and fall through to the other input mode.
                await cleanupPreparedInput();
              }
              if (crashedDuringPass) {
                if (crashPass < 2) {
                  await restartEngineAfterCrash();
                  checkCancelled();
                  continue; // full fallback chain again on the fresh engine
                }
                throw new Error('__engine_crashed__');
              }
              if (!anyPrepared) throw new Error('この端末では大きいファイルを読み込めません');
              return null;
            }
          }

          // Restart helper for the TRUE crash path only (exec
          // promise rejected / no log at all — see tryExtractOnce):
          // the instance is unusable, so terminate it, load a fresh
          // one (the startup progress shows only here and on the
          // very first load), and drop the prepared-input handle
          // — the mount / chunk files died with the old worker, so
          // the retried part re-prepares the input on the new
          // instance (extraction locks are kept, so it goes straight
          // back to the combination that was working). Ordinary
          // failures never reach this helper: their logs may end
          // with "Aborted()" and they are handled by the fallback
          // chain on the same instance instead.
          async function restartEngineAfterCrash() {
            preparedInput = null;
            logBuffer = null;
            engineCrashDetected = false;
            statusText.textContent = '変換エンジンが異常終了したため再起動しています…';
            await restartFFmpeg();
          }
          // Only the explicit sentinel counts as a crash at this
          // level. Matching "abort"/"runtimeerror" substrings in an
          // arbitrary error message would re-introduce the old bug:
          // ordinary FFmpeg failures carry "Aborted()" in their
          // log/message and must go through the normal failure path,
          // not the restart path.
          function isCrashError(e) {
            var s = String(e && e.message || e || '');
            return s === '__engine_crashed__';
          }

          try {
            // Load the engine ONCE, before the first part. Every part
            // below runs on this same instance.
            if (!loaded) {
              await loadFFmpeg(function (t, r) {
                statusText.textContent = t + (r != null && r < 1 ? ' ' + Math.round(r * 100) + '%' : '');
              });
            }
            checkCancelled();

            for (var partIndex = 0; ; partIndex++) {
              checkCancelled();
              // Note: totalParts (when known) is only a progress hint.
              // The loop always ends on an empty extraction, so a
              // mis-measured duration can never truncate the output.

              // One part, retried in place (same partIndex) only when
              // the engine crashed mid-exec; a normal failure or the
              // end-of-file signal leaves this inner loop immediately.
              var partFinished = false;
              var reachedEOF = false;
              var crashRetries = 0;
              while (!partFinished) {
                try {
                  segState = { index: partIndex, count: (totalParts > partIndex) ? totalParts : 0 };
                  statusText.textContent = 'パート ' + (partIndex + 1) + ((totalParts > partIndex) ? ' / ' + totalParts : '') + ' を取り出しています…';
                  statusSub.textContent = '';

                  // Extract ONE part by stream copy, through the fallback
                  // chain (input seek → output seek → other input mode).
                  // null means both seek methods came back empty, which —
                  // and only which — is treated as the end of the file.
                  var startSec = partIndex * segTime;
                  var extracted = await extractOnePart(partIndex, startSec, segInName);
                  checkCancelled();
                  if (!extracted) {
                    await deleteFileSafe(segInName);
                    await cleanupPreparedInput();
                    if (partIndex === 0) {
                      throw new Error('パートを取り出せませんでした。\n--- 抽出時のFFmpegログ(末尾) ---\n' + (lastExtractLogTail || '(ログが取得できませんでした)'));
                    }
                    reachedEOF = true;
                    partFinished = true;
                    break; // end of file: normal completion
                  }

                  // Convert this part with the standard settings, rebuilt
                  // for the segment file names.
                  plan = buildCurrentPlan(probedInfo, segInName, partOutName);
                  statusText.textContent = 'パート ' + (partIndex + 1) + ((totalParts > partIndex) ? ' / ' + totalParts : '') + ' を変換中…';
                  var convCode;
                  var convThrew = false;
                  logBuffer = [];
                  try {
                    convCode = await execPlanPasses(plan);
                  } catch (convErr) {
                    if (cancelled) throw convErr;
                    // Same rule as extraction: the exec promise
                    // itself rejecting means the worker is gone —
                    // a true crash, whatever the message says.
                    convThrew = true;
                    convCode = -1;
                  }
                  var convLog = (logBuffer || []).join('\n');
                  logBuffer = null;
                  checkCancelled();
                  if (convThrew) throw new Error('__engine_crashed__');
                  if (!convLog.trim()) {
                    // No log at all from an exec that returned:
                    // ffmpeg always logs, so this is a dead
                    // instance, not an ordinary failure.
                    throw new Error('__engine_crashed__');
                  }
                  // NOTE: "Aborted(" in convLog is NOT a crash here
                  // either — ffmpeg.wasm ends ordinary conversion
                  // failures with it too. A non-zero code with a
                  // log is an ordinary failure of this part.
                  if (convCode !== 0) throw new Error('パート ' + (partIndex + 1) + ' の変換に失敗しました(コード ' + convCode + ')。メモリ不足の可能性があります。');
                  var verified = await verifyOutputFile(partOutName);
                  checkCancelled();
                  var blob = await readFileToBlob(partOutName, 'video/mp4');
                  if (blob.size === 0) throw new Error('パート ' + (partIndex + 1) + ' の出力が空でした。');
                  resultParts.push({
                    name: base + '_part' + (partIndex + 1) + '.mp4',
                    blob: blob,
                    url: null,
                    duration: (verified && isFinite(verified.duration) && verified.duration > 0) ? verified.duration : segTime,
                    verify: '合格 — 映像 ' + verified.video.codec + (verified.video.profile ? ' (' + verified.video.profile + ')' : '') + (verified.video.res ? ' ' + verified.video.res : '')
                  });

                  // Free this part's FS files so their space is reused
                  // by the next part. The engine instance and the
                  // prepared input (WORKERFS mount / chunk files) are
                  // kept as-is for the next part — no restart, no
                  // re-mount, no re-load between parts.
                  await deleteFileSafe(segInName);
                  await deleteFileSafe(partOutName);
                  segState = null;
                  partFinished = true;
                } catch (partErr) {
                  if (cancelled || (partErr && partErr.message === '__cancelled__')) throw partErr;
                  if (isCrashError(partErr) && crashRetries < 2) {
                    crashRetries++;
                    segState = null;
                    await restartEngineAfterCrash();
                    checkCancelled();
                    continue; // retry the SAME part on the fresh instance
                  }
                  throw partErr;
                }
              }
              if (reachedEOF) break;
            }

            if (cancelled) return;
            if (!resultParts.length) throw new Error('変換できるパートがありませんでした。');
            segState = null;
            // Join the parts into ONE MP4 by merging their moov
            // indexes in pure JS (mergeMp4PartsBlobs). Only the
            // indexes are read and rebuilt; the mdat bodies are
            // referenced as Blob slices, so the total size does
            // not matter — a 1.6GB set of parts joins with a few
            // MB of memory and nothing passes through the engine.
            // Any failure (unexpected structure, stsd mismatch,
            // verification mismatch) falls back to the per-part
            // result with a one-line reason; converted parts are
            // never lost.
            var joined = false;
            var joinNote = '';
            joining = true;
            try {
              statusText.textContent = '索引を結合しています…';
              statusSub.textContent = '';
              barFill.style.width = '0%';
              var joinRes = await joinPartsByMoovMerge(resultParts);
              checkCancelled();
              if (joinRes && joinRes.blob && joinRes.blob.size > 0) {
                cleanupResult(false);
                resultBlob = joinRes.blob;
                resultURL = URL.createObjectURL(resultBlob);
                previewError.classList.add('hidden');
                // Preview: auto-load ONLY up to 1GB. Above that,
                // the <video> element is not touched at all here —
                // the result screen must come up (and saving must
                // work) even if Safari cannot preview a GB-scale
                // Blob. The user can load it on demand via the
                // preview button (see setupResultPreview).
                setupResultPreview(resultBlob.size);
                // Save path by size: the download anchor points
                // at the Blob's object URL, so the browser
                // streams the Blob to disk — nothing is read
                // into memory to save it. Over SHARE_LIMIT
                // (500MB) the share button is NOT shown at all:
                // handing a GB-scale File to the iOS share
                // sheet is what crashed the page after a
                // successful join, so that path is removed for
                // large results and download is primary. At or
                // below the limit, share stays primary.
                downloadBtn.href = resultURL;
                downloadBtn.setAttribute('download', outputName);
                applySingleSaveLayout(resultBlob.size);
                $('outName').textContent = outputName;
                $('outSize').textContent = fmtSize(resultBlob.size);
                renderSizeCompare(resultBlob.size);
                $('outMode').textContent = plan.modeLabel;
                $('outVerify').textContent = '合格(索引の構造検証) — ' + resultParts.length + 'パートを連結 / 長さ ' + fmtDuration(joinRes.duration);
                $('outTime').textContent = fmtElapsed(Date.now() - startTime);
                singleResult.classList.remove('hidden');
                joined = true;
              } else {
                joinNote = '連結できませんでした（' + (lastJoinReason || '結合した索引の検証に失敗しました') + '）。パート別に表示します。';
              }
            } catch (joinErr) {
              if (cancelled || (joinErr && joinErr.message === '__cancelled__')) throw joinErr;
              joined = false;
              joinNote = '連結できませんでした（' + (joinErr && joinErr.message ? joinErr.message : '結合した索引の検証に失敗しました') + '）。パート別に表示します。';
            } finally {
              joining = false;
            }
            segmenting = false;
            busy = false;
            convertBtn.disabled = false;
            barFill.style.width = '100%';
            progressPanel.classList.add('hidden');
            renderPartsResult(resultParts.length, joined, joinNote);
            resultPanel.classList.remove('hidden');
            resultPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            // Insurance: stash the parts in OPFS (streamed,
            // best-effort) so even if saving the joined file
            // crashes the page, the conversion survives and
            // can be restored — and re-joined — next open.
            scheduleBackupToOpfs();
          } catch (err) {
            segState = null; segmenting = false;
            logBuffer = null;
            // Release any prepared input and shut the engine down.
            try { await cleanupPreparedInput(); } catch (e) {}
            // Keep the engine alive for the next conversion: only a
            // true crash (dead worker) justifies throwing the
            // instance — and its ~32MB startup — away.
            if (isCrashError(err)) {
              try { if (ffmpeg) ffmpeg.terminate(); } catch (e) {}
              ffmpeg = null; loaded = false;
            }
            busy = false;
            convertBtn.disabled = false;
            progressPanel.classList.add('hidden');
            resultPanel.classList.add('hidden');
            if (!cancelled && !(err && err.message === '__cancelled__')) {
              if (err && err.message === 'この端末では大きいファイルを読み込めません') {
                showError('この端末では大きいファイルを読み込めません');
              } else if (resultParts.length) {
                showError('分割変換に失敗しました。パート ' + resultParts.length + ' までは完了しています。\n' + (err && err.message ? err.message : err));
                renderPartsResult(resultParts.length);
                resultPanel.classList.remove('hidden');
                saveBackupToOpfs();
              } else {
                showError('分割変換に失敗しました。\n' + (err && err.message ? err.message : err));
              }
            }
          } finally {
            stopTimer();
          }
        }

        /* ---------------- join parts into ONE mp4 ----------------
           Joining merges only the parts' moov indexes, in pure
           JS — FFmpeg is not involved, so the joined file never
           passes through the engine's memory and there is NO
           total-size limit (the previous concat-demuxer join had
           to give up above 1GB for exactly that reason). Each
           part's top-level boxes are scanned and only its moov
           is read; a new moov is built with summed durations,
           concatenated sample tables (stts/ctts/stss/stsz),
           chunk counts re-based in stsc, and chunk offsets
           rewritten as co64 pointing into the concatenated mdat
           bodies. The result is [ftyp][merged moov][one mdat
           header][part 1 mdat body][part 2 mdat body]… assembled
           as a single Blob whose mdat pieces are slice
           references — the media bytes are never copied into
           memory, so memory use stays at the index size (a few
           MB at most) no matter how large the total is. The
           ONLY success gate is structural: the merged moov is
           verified by re-parsing it (sample counts, stts sums
           and chunk counts must match the parts exactly). There
           is deliberately NO <video>-element metadata check and
           NO duration/size/part-count gate — for a GB-scale
           Blob, Safari can fail or stall the metadata load
           itself, which previously turned a structurally sound
           join into a false "cannot join". Any unexpected structure (an stsd that differs
           between parts beyond per-file bitrate statistics,
           unparseable boxes, a failed check) aborts the join
           and the caller keeps the per-part result — the part
           Blobs are never touched, so a failed join loses
           nothing. */

/* MP4_MERGE_BEGIN */
        // Pure-JS MP4 join by merging only the moov index boxes.
        // The media data (mdat bodies) is never read into memory:
        // the merged file is a single Blob assembled from the
        // parts' ftyp, the newly built moov, one mdat header, and
        // Blob.slice references to each part's mdat body. Memory
        // use is therefore proportional to the index size (a few
        // MB at most), independent of the total file size, so
        // there is no total-size limit on joining. These functions
        // use only Blob / Uint8Array / DataView so they can be
        // exercised outside the page as well.
        function mp4View(b) { return new DataView(b.buffer, b.byteOffset, b.byteLength); }
        function mp4U32(b, o) { return mp4View(b).getUint32(o, false); }
        function mp4U64(b, o) { return Number(mp4View(b).getBigUint64(o, false)); }
        function mp4SetU32(b, o, v) { mp4View(b).setUint32(o, v >>> 0, false); }
        function mp4SetU64(b, o, v) { mp4View(b).setBigUint64(o, BigInt(Math.round(v)), false); }
        function mp4TypeAt(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }
        function mp4WriteType(b, o, t) { for (var i = 0; i < 4; i++) b[o + i] = t.charCodeAt(i); }

        // Parse the box list inside buf[start, end). Throws on any
        // malformed box — callers treat that as "cannot join".
        function mp4ParseBoxes(buf, start, end) {
          var boxes = [];
          var off = start;
          while (off + 8 <= end) {
            var size32 = mp4U32(buf, off);
            var type = mp4TypeAt(buf, off + 4);
            var header = 8, size;
            if (size32 === 1) {
              if (off + 16 > end) throw new Error('ボックスヘッダが不正です(' + type + ')');
              size = mp4U64(buf, off + 8);
              header = 16;
            } else if (size32 === 0) {
              size = end - off;
            } else {
              size = size32;
            }
            if (size < header || off + size > end) throw new Error('ボックスサイズが不正です(' + type + ')');
            boxes.push({ type: type, start: off, size: size, headerSize: header, dataStart: off + header, dataEnd: off + size });
            off += size;
          }
          if (off !== end) throw new Error('ボックスの終端が一致しません');
          return boxes;
        }
        function mp4FindBox(boxes, type) {
          for (var i = 0; i < boxes.length; i++) if (boxes[i].type === type) return boxes[i];
          return null;
        }
        function mp4FindBoxes(boxes, type) {
          return boxes.filter(function (b) { return b.type === type; });
        }
        function mp4CloneBox(buf, box) {
          return new Uint8Array(buf.subarray(box.start, box.dataEnd));
        }
        function mp4BytesEqual(a, b) {
          if (a.length !== b.length) return false;
          for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
          return true;
        }
        // stsd comparison form. Two sample entries describe the
        // same codec setup only if every configuration byte
        // matches — but ffmpeg's muxer also stamps PER-FILE
        // bitrate statistics into stsd: the btrt box (max/avg
        // bitrate of that one file) and the max/avg bitrate
        // fields of the DecoderConfigDescriptor inside esds.
        // Those values legitimately differ between parts of the
        // same source (each part has its own bitrate stats), so
        // a naive byte comparison would reject every real join.
        // This returns a copy with ONLY those statistic fields
        // zeroed; codec configuration (avcC/hvcC, the esds
        // DecoderSpecificInfo, dimensions, sample rate, …) is
        // still compared byte for byte.
        function mp4MaskEsdsBitrates(buf, start, end) {
          var off = start;
          while (off + 2 <= end) {
            var tag = buf[off];
            var pos = off + 1, len = 0, b;
            do { b = buf[pos++]; len = (len << 7) | (b & 0x7f); } while ((b & 0x80) && pos < end);
            var contentStart = pos, contentEnd = pos + len;
            if (contentEnd > end) return;
            if (tag === 0x04) {
              // DecoderConfigDescriptor: objectType(1) +
              // streamType(1) + bufferSizeDB(3), then
              // maxBitrate(4) + avgBitrate(4) — statistics.
              for (var i = contentStart + 5; i < contentStart + 13 && i < contentEnd; i++) buf[i] = 0;
            } else if (tag === 0x03) {
              var inner = contentStart + 3; // ES_ID(2) + flags(1)
              var flags = buf[contentStart + 2];
              if (flags & 0x80) inner += 2;
              if (flags & 0x40) inner += 1 + buf[inner];
              if (flags & 0x20) inner += 2;
              mp4MaskEsdsBitrates(buf, inner, contentEnd);
            }
            off = contentEnd;
          }
        }
        var MP4_VIDEO_ENTRIES = ['avc1', 'avc3', 'hvc1', 'hev1', 'mp4v', 'encv', 'vp09', 'vp08', 'av01', 'mjpg', 'jpeg'];
        var MP4_AUDIO_ENTRIES = ['mp4a', 'enca', 'ac-3', 'ec-3', 'Opus', 'dOps', 'alac', 'mp3 ', '.mp3', 'samr', 'sawb'];
        function mp4StsdComparable(raw) {
          var copy = new Uint8Array(raw);
          var header = (mp4U32(copy, 0) === 1) ? 16 : 8;
          var count = mp4U32(copy, header + 4);
          var p = header + 8;
          for (var e = 0; e < count; e++) {
            if (p + 8 > copy.length) break;
            var eSize = mp4U32(copy, p);
            var eType = mp4TypeAt(copy, p + 4);
            if (eSize < 8 || p + eSize > copy.length) break;
            var childOff = 0;
            if (MP4_VIDEO_ENTRIES.indexOf(eType) !== -1) childOff = 86;
            else if (MP4_AUDIO_ENTRIES.indexOf(eType) !== -1) childOff = 36;
            if (childOff) {
              try {
                var kids = mp4ParseBoxes(copy, p + childOff, p + eSize);
                kids.forEach(function (kid) {
                  var i;
                  if (kid.type === 'btrt') {
                    for (i = kid.dataStart; i < kid.dataEnd; i++) copy[i] = 0;
                  } else if (kid.type === 'esds') {
                    mp4MaskEsdsBitrates(copy, kid.dataStart + 4, kid.dataEnd);
                  }
                });
              } catch (err) { /* unparseable children: compare raw */ }
            }
            p += eSize;
          }
          return copy;
        }
        function mp4MakeBox(type, payload) {
          var out = new Uint8Array(8 + payload.length);
          mp4SetU32(out, 0, out.length);
          mp4WriteType(out, 4, type);
          out.set(payload, 8);
          return out;
        }
        function mp4ConcatBytes(list) {
          var total = 0, i;
          for (i = 0; i < list.length; i++) total += list[i].length;
          var out = new Uint8Array(total), off = 0;
          for (i = 0; i < list.length; i++) { out.set(list[i], off); off += list[i].length; }
          return out;
        }

        // --- sample-table parsers (payload = box content) ---
        function mp4ParseStts(buf, box) {
          var p = box.dataStart;
          var count = mp4U32(buf, p + 4);
          var entries = [];
          for (var i = 0; i < count; i++) entries.push([mp4U32(buf, p + 8 + i * 8), mp4U32(buf, p + 12 + i * 8)]);
          return { vf: new Uint8Array(buf.subarray(p, p + 4)), entries: entries };
        }
        function mp4ParseCtts(buf, box) {
          var p = box.dataStart;
          var count = mp4U32(buf, p + 4);
          var entries = [];
          for (var i = 0; i < count; i++) entries.push([mp4U32(buf, p + 8 + i * 8), mp4U32(buf, p + 12 + i * 8)]);
          return { vf: new Uint8Array(buf.subarray(p, p + 4)), entries: entries };
        }
        function mp4ParseStss(buf, box) {
          var p = box.dataStart;
          var count = mp4U32(buf, p + 4);
          var entries = [];
          for (var i = 0; i < count; i++) entries.push(mp4U32(buf, p + 8 + i * 4));
          return { vf: new Uint8Array(buf.subarray(p, p + 4)), entries: entries };
        }
        function mp4ParseStsc(buf, box) {
          var p = box.dataStart;
          var count = mp4U32(buf, p + 4);
          var entries = [];
          for (var i = 0; i < count; i++) {
            var o = p + 8 + i * 12;
            entries.push([mp4U32(buf, o), mp4U32(buf, o + 4), mp4U32(buf, o + 8)]);
          }
          return { vf: new Uint8Array(buf.subarray(p, p + 4)), entries: entries };
        }
        function mp4ParseStsz(buf, box) {
          var p = box.dataStart;
          var sampleSize = mp4U32(buf, p + 4);
          var sampleCount = mp4U32(buf, p + 8);
          var entries = null;
          if (sampleSize === 0) {
            entries = [];
            for (var i = 0; i < sampleCount; i++) entries.push(mp4U32(buf, p + 12 + i * 4));
          }
          return { vf: new Uint8Array(buf.subarray(p, p + 4)), sampleSize: sampleSize, sampleCount: sampleCount, entries: entries };
        }
        function mp4ParseChunkOffsets(buf, box) {
          var p = box.dataStart;
          var count = mp4U32(buf, p + 4);
          var entries = [];
          var i;
          if (box.type === 'co64') {
            for (i = 0; i < count; i++) entries.push(mp4U64(buf, p + 8 + i * 8));
          } else {
            for (i = 0; i < count; i++) entries.push(mp4U32(buf, p + 8 + i * 4));
          }
          return { vf: new Uint8Array(buf.subarray(p, p + 4)), entries: entries };
        }
        function mp4EntriesTotalCount(entries) {
          var n = 0;
          for (var i = 0; i < entries.length; i++) n += entries[i][0];
          return n;
        }
        function mp4EntriesTotalDuration(entries) {
          var n = 0;
          for (var i = 0; i < entries.length; i++) n += entries[i][0] * entries[i][1];
          return n;
        }
        // Append run-length entries, fusing a boundary run that
        // continues with the same value.
        function mp4AppendRuns(dst, src) {
          for (var i = 0; i < src.length; i++) {
            var last = dst[dst.length - 1];
            if (last && last[1] === src[i][1]) last[0] += src[i][0];
            else dst.push([src[i][0], src[i][1]]);
          }
        }

        // --- sample-table builders ---
        function mp4BuildRunTable(type, vf, entries) {
          var payload = new Uint8Array(8 + entries.length * 8);
          payload.set(vf, 0);
          mp4SetU32(payload, 4, entries.length);
          for (var i = 0; i < entries.length; i++) {
            mp4SetU32(payload, 8 + i * 8, entries[i][0]);
            mp4SetU32(payload, 12 + i * 8, entries[i][1]);
          }
          return mp4MakeBox(type, payload);
        }
        function mp4BuildStss(vf, entries) {
          var payload = new Uint8Array(8 + entries.length * 4);
          payload.set(vf, 0);
          mp4SetU32(payload, 4, entries.length);
          for (var i = 0; i < entries.length; i++) mp4SetU32(payload, 8 + i * 4, entries[i]);
          return mp4MakeBox('stss', payload);
        }
        function mp4BuildStsc(vf, entries) {
          var payload = new Uint8Array(8 + entries.length * 12);
          payload.set(vf, 0);
          mp4SetU32(payload, 4, entries.length);
          for (var i = 0; i < entries.length; i++) {
            var o = 8 + i * 12;
            mp4SetU32(payload, o, entries[i][0]);
            mp4SetU32(payload, o + 4, entries[i][1]);
            mp4SetU32(payload, o + 8, entries[i][2]);
          }
          return mp4MakeBox('stsc', payload);
        }
        function mp4BuildStsz(vf, sampleSize, entries) {
          var n = (sampleSize === 0) ? entries.length : 0;
          var payload = new Uint8Array(12 + (sampleSize === 0 ? entries.length * 4 : 0));
          payload.set(vf, 0);
          mp4SetU32(payload, 4, sampleSize);
          // sampleCount: for fixed-size samples the caller passes
          // the total via entries === null + sampleSize; handled by
          // mp4BuildStszFixed below. Here entries carry the count.
          mp4SetU32(payload, 8, (sampleSize === 0) ? entries.length : n);
          if (sampleSize === 0) {
            for (var i = 0; i < entries.length; i++) mp4SetU32(payload, 12 + i * 4, entries[i]);
          }
          return mp4MakeBox('stsz', payload);
        }
        function mp4BuildStszFixed(vf, sampleSize, sampleCount) {
          var payload = new Uint8Array(12);
          payload.set(vf, 0);
          mp4SetU32(payload, 4, sampleSize);
          mp4SetU32(payload, 8, sampleCount);
          return mp4MakeBox('stsz', payload);
        }
        function mp4BuildCo64(vf, offsets) {
          var payload = new Uint8Array(8 + offsets.length * 8);
          payload.set(vf, 0);
          mp4SetU32(payload, 4, offsets.length);
          for (var i = 0; i < offsets.length; i++) mp4SetU64(payload, 8 + i * 8, offsets[i]);
          return mp4MakeBox('co64', payload);
        }

        // Duration fields: mvhd/mdhd share a layout (payload
        // offset 16 for version 0, 24 for version 1); tkhd's
        // duration sits at payload offset 20 (v0) / 28 (v1).
        function mp4PatchDuration(rawBox, kind, newDuration) {
          var header = 8;
          var size32 = mp4U32(rawBox, 0);
          if (size32 === 1) header = 16;
          var version = rawBox[header];
          var off;
          if (kind === 'tkhd') off = header + (version === 1 ? 28 : 20);
          else off = header + (version === 1 ? 24 : 16);
          if (version === 1) mp4SetU64(rawBox, off, newDuration);
          else {
            if (newDuration > 4294967295) throw new Error(kind + 'ボックスのdurationが32bit上限を超えました(version 0ボックスでは表せません)');
            mp4SetU32(rawBox, off, newDuration);
          }
          return rawBox;
        }
        function mp4ReadTimescaleDuration(rawBox, kind) {
          var header = 8;
          if (mp4U32(rawBox, 0) === 1) header = 16;
          var version = rawBox[header];
          if (kind === 'tkhd') {
            // tkhd has no timescale of its own (it uses mvhd's).
            var doff = header + (version === 1 ? 28 : 20);
            return { timescale: 0, duration: version === 1 ? mp4U64(rawBox, doff) : mp4U32(rawBox, doff) };
          }
          var toff = header + (version === 1 ? 20 : 12);
          var dfoff = header + (version === 1 ? 24 : 16);
          return {
            timescale: mp4U32(rawBox, toff),
            duration: version === 1 ? mp4U64(rawBox, dfoff) : mp4U32(rawBox, dfoff)
          };
        }

        // Parse one trak box (inside a moov buffer) into the
        // pieces the merger needs. Throws on unexpected structure.
        function mp4ParseTrack(buf, trakBox) {
          var children = mp4ParseBoxes(buf, trakBox.dataStart, trakBox.dataEnd);
          var tkhdBox = mp4FindBox(children, 'tkhd');
          var mdiaBox = mp4FindBox(children, 'mdia');
          if (!tkhdBox || !mdiaBox) throw new Error('トラック構造が想定外です(tkhd/mdia)');
          var mdiaChildren = mp4ParseBoxes(buf, mdiaBox.dataStart, mdiaBox.dataEnd);
          var mdhdBox = mp4FindBox(mdiaChildren, 'mdhd');
          var hdlrBox = mp4FindBox(mdiaChildren, 'hdlr');
          var minfBox = mp4FindBox(mdiaChildren, 'minf');
          if (!mdhdBox || !minfBox) throw new Error('トラック構造が想定外です(mdhd/minf)');
          var minfChildren = mp4ParseBoxes(buf, minfBox.dataStart, minfBox.dataEnd);
          var stblBox = mp4FindBox(minfChildren, 'stbl');
          if (!stblBox) throw new Error('トラック構造が想定外です(stbl)');
          var stblChildren = mp4ParseBoxes(buf, stblBox.dataStart, stblBox.dataEnd);
          var stsdBox = mp4FindBox(stblChildren, 'stsd');
          var sttsBox = mp4FindBox(stblChildren, 'stts');
          var stscBox = mp4FindBox(stblChildren, 'stsc');
          var stszBox = mp4FindBox(stblChildren, 'stsz');
          var stcoBox = mp4FindBox(stblChildren, 'stco') || mp4FindBox(stblChildren, 'co64');
          if (!stsdBox || !sttsBox || !stscBox || !stszBox || !stcoBox) {
            throw new Error('サンプルテーブルが不足しています');
          }
          var cttsBox = mp4FindBox(stblChildren, 'ctts');
          var stssBox = mp4FindBox(stblChildren, 'stss');
          var mdhd = mp4ReadTimescaleDuration(mp4CloneBox(buf, mdhdBox), 'mdhd');
          var handler = '';
          if (hdlrBox) handler = mp4TypeAt(buf, hdlrBox.dataStart + 8);
          var stsz = mp4ParseStsz(buf, stszBox);
          var stts = mp4ParseStts(buf, sttsBox);
          if (mp4EntriesTotalCount(stts.entries) !== stsz.sampleCount) {
            throw new Error('サンプル数が一致しません(stts/stsz)');
          }
          var ctts = cttsBox ? mp4ParseCtts(buf, cttsBox) : null;
          if (ctts && mp4EntriesTotalCount(ctts.entries) !== stsz.sampleCount) {
            throw new Error('サンプル数が一致しません(ctts/stsz)');
          }
          return {
            trakBox: trakBox, children: children,
            tkhdBox: tkhdBox, mdiaBox: mdiaBox, mdiaChildren: mdiaChildren,
            mdhdBox: mdhdBox, minfBox: minfBox, minfChildren: minfChildren,
            stblBox: stblBox, stblChildren: stblChildren,
            stsdRaw: mp4CloneBox(buf, stsdBox),
            handler: handler,
            mdhdTimescale: mdhd.timescale, mdhdDuration: mdhd.duration,
            stts: stts, ctts: ctts,
            stss: stssBox ? mp4ParseStss(buf, stssBox) : null,
            stsc: mp4ParseStsc(buf, stscBox),
            stsz: stsz,
            chunkOffsets: mp4ParseChunkOffsets(buf, stcoBox)
          };
        }

        // Parse a whole moov box buffer (header included).
        function mp4ParseMoov(moovBuf) {
          var header = 8;
          if (mp4U32(moovBuf, 0) === 1) header = 16;
          if (mp4TypeAt(moovBuf, 4) !== 'moov') throw new Error('moovが見つかりません');
          var children = mp4ParseBoxes(moovBuf, header, moovBuf.length);
          var mvhdBox = mp4FindBox(children, 'mvhd');
          if (!mvhdBox) throw new Error('mvhdが見つかりません');
          var mvhd = mp4ReadTimescaleDuration(mp4CloneBox(moovBuf, mvhdBox), 'mvhd');
          var trakBoxes = mp4FindBoxes(children, 'trak');
          if (!trakBoxes.length) throw new Error('トラックがありません');
          var tracks = trakBoxes.map(function (tb) { return mp4ParseTrack(moovBuf, tb); });
          return { children: children, mvhdBox: mvhdBox, mvhdTimescale: mvhd.timescale, mvhdDuration: mvhd.duration, tracks: tracks };
        }

        // Scan a part Blob's top-level boxes, reading only the
        // 16-byte headers — never the mdat body.
        async function mp4ScanTopLevel(blob) {
          var boxes = [];
          var off = 0;
          while (off + 8 <= blob.size) {
            var hdr = new Uint8Array(await blob.slice(off, Math.min(blob.size, off + 16)).arrayBuffer());
            var size32 = mp4U32(hdr, 0);
            var type = mp4TypeAt(hdr, 4);
            var header = 8, size;
            if (size32 === 1) { size = mp4U64(hdr, 8); header = 16; }
            else if (size32 === 0) size = blob.size - off;
            else size = size32;
            if (size < header || off + size > blob.size) throw new Error('トップレベルボックスが不正です(' + type + ')');
            boxes.push({ type: type, start: off, size: size, headerSize: header, dataStart: off + header, dataEnd: off + size });
            off += size;
          }
          if (off !== blob.size) throw new Error('トップレベルボックスの終端が一致しません');
          return boxes;
        }

        // Merge an array of part Blobs (each an ordinary faststart
        // MP4) into ONE MP4 Blob. Only each part's moov is read
        // into memory — the mdat bodies and the parts as a whole
        // are NEVER read via arrayBuffer/readFile here; the
        // result references the bodies via Blob.slice, so there
        // is NO limit on total size, part count, or single-part
        // size. Throws an Error naming the exact part / track /
        // box that failed when the structure is not one this
        // merger can handle. onProgress(text, ratio) is called
        // per part so a 27-part join never looks frozen, and the
        // loop yields between parts so the browser can paint it
        // (and release the previous part's raw moov buffer: only
        // part 1's moov bytes are kept, for cloning its boxes).
        async function mergeMp4PartsBlobs(partBlobs, onProgress) {
          if (!partBlobs || partBlobs.length < 1) throw new Error('連結するパートがありません');
          var infos = [];
          for (var pi = 0; pi < partBlobs.length; pi++) {
            if (onProgress) onProgress('索引を結合しています… パート ' + (pi + 1) + ' / ' + partBlobs.length + ' の索引を読み込み中', pi / partBlobs.length);
            // Let the progress paint (and the previous part's
            // temporaries be collected) before the next index.
            await new Promise(function (r) { setTimeout(r, 0); });
            var blob = partBlobs[pi];
            var parsed, moovBuf, top, ftyp, moov, mdats;
            try {
              top = await mp4ScanTopLevel(blob);
              ftyp = mp4FindBox(top, 'ftyp');
              moov = mp4FindBox(top, 'moov');
              mdats = mp4FindBoxes(top, 'mdat');
              if (!ftyp) throw new Error('ftypボックスがありません');
              if (!moov) throw new Error('moovボックス(索引)がありません');
              if (mdats.length !== 1) throw new Error('mdatボックスが ' + mdats.length + ' 個あります(想定は1個)');
              moovBuf = new Uint8Array(await blob.slice(moov.start, moov.dataEnd).arrayBuffer());
              parsed = mp4ParseMoov(moovBuf);
            } catch (scanErr) {
              if (scanErr && scanErr.message === '__cancelled__') throw scanErr;
              throw new Error('パート' + (pi + 1) + 'の索引が解析できませんでした: ' + (scanErr && scanErr.message ? scanErr.message : scanErr));
            }
            infos.push({ blob: blob, top: top, ftyp: ftyp, moov: moov, mdat: mdats[0], moovBuf: (pi === 0 ? moovBuf : null), parsed: parsed });
            moovBuf = null;
          }
          if (onProgress) onProgress('索引を結合しています… 全パートの索引を読み終えました。サンプル表を結合中', 0.7);
          var first = infos[0];
          var trackCount = first.parsed.tracks.length;
          var mvhdTimescale = first.parsed.mvhdTimescale;
          if (!mvhdTimescale) throw new Error('パート1の索引: mvhdボックスのtimescaleが不正です');
          for (pi = 1; pi < infos.length; pi++) {
            if (infos[pi].parsed.tracks.length !== trackCount) throw new Error('パート' + (pi + 1) + 'の索引: トラック数がパート1と異なります(' + infos[pi].parsed.tracks.length + ' 本 vs ' + trackCount + ' 本)');
            if (infos[pi].parsed.mvhdTimescale !== mvhdTimescale) throw new Error('パート' + (pi + 1) + 'の索引: mvhdのtimescaleがパート1と異なります');
          }

          // Per-track merged tables (chunk offsets are filled in
          // on the second build pass, once the merged moov size —
          // and therefore every mdat body's final position — is
          // known; co64 entries are fixed-size, so the size does
          // not change between passes).
          var merged = [];
          for (var ti = 0; ti < trackCount; ti++) {
            var t0 = first.parsed.tracks[ti];
            var sttsEntries = [], cttsEntries = null, stssEntries = null;
            var stscEntries = [], stszEntries = null, stszFixedCount = 0;
            var totalSamples = 0, totalChunks = 0, totalDurationUnits = 0;
            var anyCtts = false, anyStss = false;
            for (pi = 0; pi < infos.length; pi++) {
              var tr = infos[pi].parsed.tracks[ti];
              if (tr.handler !== t0.handler) throw new Error('パート' + (pi + 1) + 'のトラック' + (ti + 1) + ': 種別(handler)がパート1と異なります');
              if (tr.mdhdTimescale !== t0.mdhdTimescale) throw new Error('パート' + (pi + 1) + 'のトラック' + (ti + 1) + ': mdhdのtimescaleがパート1と異なります');
              if (!mp4BytesEqual(mp4StsdComparable(tr.stsdRaw), mp4StsdComparable(t0.stsdRaw))) throw new Error('パート' + (pi + 1) + 'のトラック' + (ti + 1) + ': コーデック設定(stsdボックス)がパート1と異なります');
              if (tr.stsz.sampleSize !== t0.stsz.sampleSize) throw new Error('パート' + (pi + 1) + 'のトラック' + (ti + 1) + ': stszボックスのサンプルサイズ形式がパート1と異なります');
              if (tr.ctts) anyCtts = true;
              if (tr.stss) anyStss = true;
            }
            if (anyCtts) cttsEntries = [];
            if (anyStss) stssEntries = [];
            var chunkOffsetBase = 0, sampleBase = 0;
            for (pi = 0; pi < infos.length; pi++) {
              var trk = infos[pi].parsed.tracks[ti];
              mp4AppendRuns(sttsEntries, trk.stts.entries);
              totalDurationUnits += mp4EntriesTotalDuration(trk.stts.entries);
              if (cttsEntries) {
                if (trk.ctts) mp4AppendRuns(cttsEntries, trk.ctts.entries);
                else {
                  // No ctts in this part: all its samples carry
                  // offset 0, expressed as one run.
                  mp4AppendRuns(cttsEntries, [[trk.stsz.sampleCount, 0]]);
                }
              }
              if (stssEntries) {
                if (trk.stss) {
                  for (var si2 = 0; si2 < trk.stss.entries.length; si2++) stssEntries.push(trk.stss.entries[si2] + sampleBase);
                } else {
                  // No stss in this part: every sample is a sync sample.
                  for (var sj = 1; sj <= trk.stsz.sampleCount; sj++) stssEntries.push(sj + sampleBase);
                }
              }
              for (var sci = 0; sci < trk.stsc.entries.length; sci++) {
                var e = trk.stsc.entries[sci];
                stscEntries.push([e[0] + chunkOffsetBase, e[1], e[2]]);
              }
              if (trk.stsz.sampleSize === 0) {
                if (!stszEntries) stszEntries = [];
                for (var szi = 0; szi < trk.stsz.entries.length; szi++) stszEntries.push(trk.stsz.entries[szi]);
              } else {
                stszFixedCount += trk.stsz.sampleCount;
              }
              // Validate that every chunk of this track points
              // inside this part's mdat body, and enumerate the
              // samples per chunk (stsc + stsz) to confirm the
              // chunk layout is consistent.
              var mdatStart = infos[pi].mdat.dataStart, mdatEnd = infos[pi].mdat.dataEnd;
              for (var ci = 0; ci < trk.chunkOffsets.entries.length; ci++) {
                var co = trk.chunkOffsets.entries[ci];
                if (co < mdatStart || co >= mdatEnd) throw new Error('パート' + (pi + 1) + 'のトラック' + (ti + 1) + ': stco/co64ボックスのチャンク位置(' + (ci + 1) + '番目)がmdatの外を指しています');
              }
              var enumerated = 0, chunkIdx = 0;
              for (var sce = 0; sce < trk.stsc.entries.length; sce++) {
                var runStart = trk.stsc.entries[sce][0];
                var runEnd = (sce + 1 < trk.stsc.entries.length) ? trk.stsc.entries[sce + 1][0] : trk.chunkOffsets.entries.length + 1;
                if (runStart !== chunkIdx + 1) throw new Error('パート' + (pi + 1) + 'のトラック' + (ti + 1) + ': stscボックスのチャンク列挙が連続していません');
                for (var cc = runStart; cc < runEnd; cc++) { enumerated += trk.stsc.entries[sce][1]; chunkIdx++; }
              }
              if (enumerated !== trk.stsz.sampleCount) throw new Error('パート' + (pi + 1) + 'のトラック' + (ti + 1) + ': stsc/stszボックスのサンプル数が一致しません');
              totalSamples += trk.stsz.sampleCount;
              totalChunks += trk.chunkOffsets.entries.length;
              chunkOffsetBase += trk.chunkOffsets.entries.length;
              sampleBase += trk.stsz.sampleCount;
            }
            var mdhdTotal = totalDurationUnits;
            var tkhdTotal = Math.round(mdhdTotal * mvhdTimescale / t0.mdhdTimescale);
            merged.push({
              track: t0, sttsEntries: sttsEntries, cttsEntries: cttsEntries,
              stssEntries: stssEntries, stscEntries: stscEntries,
              stszEntries: stszEntries, stszFixedCount: stszFixedCount,
              totalSamples: totalSamples, totalChunks: totalChunks,
              mdhdTotal: mdhdTotal, tkhdTotal: tkhdTotal
            });
          }
          var mvhdTotal = 0;
          merged.forEach(function (mg) { if (mg.tkhdTotal > mvhdTotal) mvhdTotal = mg.tkhdTotal; });

          function buildMoov(offsetsPerTrack) {
            var moovChildren = [];
            var trakIndex = 0;
            first.parsed.children.forEach(function (child) {
              if (child.type === 'mvhd') {
                moovChildren.push(mp4PatchDuration(mp4CloneBox(first.moovBuf, child), 'mvhd', mvhdTotal));
              } else if (child.type === 'trak') {
                var mg = merged[trakIndex++];
                var tr = mg.track;
                // --- stbl ---
                var stblChildren = [];
                var coEmitted = false, cttsEmitted = false, stssEmitted = false;
                tr.stblChildren.forEach(function (sc) {
                  if (sc.type === 'stts') {
                    stblChildren.push(mp4BuildRunTable('stts', tr.stts.vf, mg.sttsEntries));
                    if (mg.cttsEntries && !tr.cttsPresent) {
                      stblChildren.push(mp4BuildRunTable('ctts', mg.cttsVf, mg.cttsEntries));
                      cttsEmitted = true;
                    }
                  } else if (sc.type === 'ctts') {
                    if (mg.cttsEntries) { stblChildren.push(mp4BuildRunTable('ctts', tr.ctts.vf, mg.cttsEntries)); cttsEmitted = true; }
                  } else if (sc.type === 'stss') {
                    if (mg.stssEntries) { stblChildren.push(mp4BuildStss(tr.stss.vf, mg.stssEntries)); stssEmitted = true; }
                  } else if (sc.type === 'stsc') {
                    stblChildren.push(mp4BuildStsc(tr.stsc.vf, mg.stscEntries));
                  } else if (sc.type === 'stsz') {
                    if (tr.stsz.sampleSize === 0) stblChildren.push(mp4BuildStsz(tr.stsz.vf, 0, mg.stszEntries));
                    else stblChildren.push(mp4BuildStszFixed(tr.stsz.vf, tr.stsz.sampleSize, mg.stszFixedCount));
                  } else if (sc.type === 'stco' || sc.type === 'co64') {
                    if (!coEmitted) {
                      stblChildren.push(mp4BuildCo64(tr.chunkOffsets.vf, offsetsPerTrack[merged.indexOf(mg)]));
                      coEmitted = true;
                    }
                  } else {
                    stblChildren.push(mp4CloneBox(first.moovBuf, sc));
                  }
                });
                if (mg.cttsEntries && !cttsEmitted) stblChildren.push(mp4BuildRunTable('ctts', mg.cttsVf, mg.cttsEntries));
                if (mg.stssEntries && !stssEmitted) stblChildren.push(mp4BuildStss(mg.stssVf, mg.stssEntries));
                var stblBox = mp4MakeBox('stbl', mp4ConcatBytes(stblChildren));
                // --- minf ---
                var minfChildren = [];
                tr.minfChildren.forEach(function (mc) {
                  if (mc.type === 'stbl') minfChildren.push(stblBox);
                  else minfChildren.push(mp4CloneBox(first.moovBuf, mc));
                });
                var minfBox = mp4MakeBox('minf', mp4ConcatBytes(minfChildren));
                // --- mdia ---
                var mdiaChildren = [];
                tr.mdiaChildren.forEach(function (dc) {
                  if (dc.type === 'mdhd') mdiaChildren.push(mp4PatchDuration(mp4CloneBox(first.moovBuf, dc), 'mdhd', mg.mdhdTotal));
                  else if (dc.type === 'minf') mdiaChildren.push(minfBox);
                  else mdiaChildren.push(mp4CloneBox(first.moovBuf, dc));
                });
                var mdiaBox = mp4MakeBox('mdia', mp4ConcatBytes(mdiaChildren));
                // --- trak (edts/elst is dropped: sample timing
                // is fully expressed by ctts) ---
                var trakChildren = [];
                tr.children.forEach(function (tc) {
                  if (tc.type === 'tkhd') trakChildren.push(mp4PatchDuration(mp4CloneBox(first.moovBuf, tc), 'tkhd', mg.tkhdTotal));
                  else if (tc.type === 'mdia') trakChildren.push(mdiaBox);
                  else if (tc.type === 'edts') { /* dropped */ }
                  else trakChildren.push(mp4CloneBox(first.moovBuf, tc));
                });
                moovChildren.push(mp4MakeBox('trak', mp4ConcatBytes(trakChildren)));
              } else {
                moovChildren.push(mp4CloneBox(first.moovBuf, child));
              }
            });
            return mp4MakeBox('moov', mp4ConcatBytes(moovChildren));
          }

          // ctts/stss version-flags + presence bookkeeping used by
          // buildMoov when part 1 lacks a table that a later part
          // has (the merged table then takes that part's vf).
          merged.forEach(function (mg) {
            mg.cttsVf = mg.track.ctts ? mg.track.ctts.vf : null;
            mg.stssVf = mg.track.stss ? mg.track.stss.vf : null;
            mg.track.cttsPresent = !!mg.track.ctts;
            if (!mg.cttsVf || !mg.stssVf) {
              for (var i = 0; i < infos.length; i++) {
                var tr = infos[i].parsed.tracks[merged.indexOf(mg)];
                if (!mg.cttsVf && tr.ctts) mg.cttsVf = tr.ctts.vf;
                if (!mg.stssVf && tr.stss) mg.stssVf = tr.stss.vf;
              }
            }
            if (mg.cttsEntries && !mg.cttsVf) mg.cttsVf = new Uint8Array(4);
            if (mg.stssEntries && !mg.stssVf) mg.stssVf = new Uint8Array(4);
          });

          // Pass 1: placeholder offsets -> merged moov size.
          var placeholder = merged.map(function (mg) {
            var a = [];
            for (var i = 0; i < mg.totalChunks; i++) a.push(0);
            return a;
          });
          var moovSize = buildMoov(placeholder).length;

          // Final layout: [ftyp][merged moov][mdat header][bodies…]
          var MDAT_HEADER = 16; // 64-bit extended size, always safe
          var mdatDataStart = first.ftyp.size + moovSize + MDAT_HEADER;
          var offsetsPerTrack = merged.map(function () { return []; });
          var bodyTotal = 0;
          var partDataStart = mdatDataStart;
          infos.forEach(function (info, pIdx) {
            for (var t = 0; t < trackCount; t++) {
              var trk = info.parsed.tracks[t];
              for (var c = 0; c < trk.chunkOffsets.entries.length; c++) {
                offsetsPerTrack[t].push(partDataStart + (trk.chunkOffsets.entries[c] - info.mdat.dataStart));
              }
            }
            var bodySize = info.mdat.size - info.mdat.headerSize;
            bodyTotal += bodySize;
            partDataStart += bodySize;
          });

          // Pass 2: real offsets (same size — co64 is fixed-width).
          var finalMoov;
          try {
            finalMoov = buildMoov(offsetsPerTrack);
          } catch (buildErr) {
            throw new Error('結合した索引(moov)の構築に失敗しました: ' + (buildErr && buildErr.message ? buildErr.message : buildErr));
          }
          if (finalMoov.length !== moovSize) throw new Error('結合した索引(moov)の構築に失敗しました: サイズが1回目と2回目で変わりました');

          // THE join gate — structural verification ONLY: the
          // rebuilt moov is re-parsed and, per track, the sample
          // count, the stts duration sum (exact, in track units)
          // and the chunk count must equal the parts' totals.
          // Nothing else gates the join: no <video> metadata
          // load (Safari can fail or stall on that alone for a
          // GB-scale Blob), no comparison against durations
          // measured elsewhere, and no size/part-count limit.
          // The mdhd cross-check below is only a sanity check
          // with a tolerance that SCALES with the part count —
          // each part's mdhd duration is rounded to its own
          // timescale, so a fixed 1s tolerance falsely rejected
          // many-part joins (27 parts × rounding alone exceeds
          // it) even when every exact check passed.
          if (onProgress) onProgress('索引を結合しています… 結合した索引を検証中', 0.9);
          var check;
          try {
            check = mp4ParseMoov(finalMoov);
          } catch (verifyErr) {
            throw new Error('結合した索引の検証に失敗しました: 再解析できませんでした: ' + (verifyErr && verifyErr.message ? verifyErr.message : verifyErr));
          }
          if (check.tracks.length !== trackCount) throw new Error('結合した索引の検証に失敗しました: トラック数が一致しません(' + check.tracks.length + ' 本 vs ' + trackCount + ' 本)');
          for (var vt = 0; vt < trackCount; vt++) {
            var ct = check.tracks[vt], mgv = merged[vt];
            if (ct.stsz.sampleCount !== mgv.totalSamples) throw new Error('結合した索引の検証に失敗しました: トラック' + (vt + 1) + 'のサンプル数(stsz)が一致しません');
            if (mp4EntriesTotalDuration(ct.stts.entries) !== mgv.mdhdTotal) throw new Error('結合した索引の検証に失敗しました: トラック' + (vt + 1) + 'のstts合計が一致しません');
            if (ct.chunkOffsets.entries.length !== mgv.totalChunks) throw new Error('結合した索引の検証に失敗しました: トラック' + (vt + 1) + 'のチャンク数(co64)が一致しません');
            var partDurSec = 0;
            for (var vp = 0; vp < infos.length; vp++) {
              var pt2 = infos[vp].parsed.tracks[vt];
              partDurSec += pt2.mdhdDuration / pt2.mdhdTimescale;
            }
            var mergedSec = mgv.mdhdTotal / mgv.track.mdhdTimescale;
            var durTol = Math.max(2, infos.length * 0.5, partDurSec * 0.02);
            if (Math.abs(mergedSec - partDurSec) > durTol) throw new Error('結合した索引の検証に失敗しました: トラック' + (vt + 1) + 'の長さの合計がパート合計と大きくずれています');
          }
          if (onProgress) onProgress('索引を結合しています… 検証が完了しました', 1);

          var mdatHeader = new Uint8Array(MDAT_HEADER);
          mp4SetU32(mdatHeader, 0, 1);
          mp4WriteType(mdatHeader, 4, 'mdat');
          mp4SetU64(mdatHeader, 8, bodyTotal + MDAT_HEADER);

          var pieces = [];
          pieces.push(first.blob.slice(first.ftyp.start, first.ftyp.dataEnd));
          pieces.push(new Blob([finalMoov], { type: 'video/mp4' }));
          pieces.push(new Blob([mdatHeader], { type: 'video/mp4' }));
          infos.forEach(function (info) {
            pieces.push(info.blob.slice(info.mdat.dataStart, info.mdat.dataEnd));
          });
          var mergedBlob = new Blob(pieces, { type: 'video/mp4' });
          return { blob: mergedBlob, duration: mvhdTotal / mvhdTimescale };
        }
        /* MP4_MERGE_END */

        /* ---------------- join entry point ----------------
           Success is decided ONLY by the structural verification
           inside mergeMp4PartsBlobs (re-parsing the rebuilt moov:
           per-track sample counts / stts sums / chunk counts must
           match the parts). There is no total-size, part-count or
           single-part-size limit, no comparison against a
           duration measured elsewhere, and no <video> metadata
           gate — all three falsely rejected large joins before.
           On failure lastJoinReason carries the specific cause
           (which part / track / box, and why) from the merger. */
        var lastJoinReason = '';

        async function joinPartsByMoovMerge(parts) {
          lastJoinReason = '';
          var res = null;
          try {
            res = await mergeMp4PartsBlobs(parts.map(function (pt) { return pt.blob; }), function (text, ratio) {
              // Join progress: the progress panel is still up at
              // this point, so a 27-part index merge shows what it
              // is doing instead of looking frozen.
              statusText.textContent = text;
              statusSub.textContent = (ratio != null) ? '連結 ' + Math.round(ratio * 100) + '%' : '';
              if (ratio != null) barFill.style.width = (ratio * 100).toFixed(1) + '%';
            });
          } catch (e) {
            if (cancelled || (e && e.message === '__cancelled__')) throw e;
            lastJoinReason = (e && e.message) ? e.message : String(e);
            return null;
          }
          checkCancelled();
          if (!res || !res.blob || res.blob.size === 0) {
            lastJoinReason = '結合した索引の検証に失敗しました: 連結ファイルが空でした';
            return null;
          }
          return res;
        }

        // Main display is the joined single MP4 when concatenation
        // succeeded; the per-part list is then only a small backup
        // (no per-part previews). Without a joined file it is the
        // full result, with a preview per part — except when there
        // are many parts or a GB-scale total, where auto-loading
        // dozens of <video> previews at once could itself exhaust
        // the device: each preview then loads only on tap.
        function renderPartsResult(count, asBackup, note) {
          var lazyPartPreviews = false;
          (function () {
            var t = 0;
            resultParts.forEach(function (pt) { t += pt.blob.size; });
            lazyPartPreviews = (count > 8 || t > PREVIEW_AUTOLOAD_LIMIT);
          })();
          if (asBackup) {
            partsResult.classList.remove('hidden');
            partsResult.classList.add('parts-backup');
          } else {
            singleResult.classList.add('hidden');
            partsResult.classList.remove('hidden');
            partsResult.classList.remove('parts-backup');
          }
          var totalSize = 0;
          resultParts.forEach(function (pt) { totalSize += pt.blob.size; });
          partsSummary.textContent = asBackup
            ? '予備パート: ' + count + '個 / 合計 ' + fmtSize(totalSize) + '（連結版が再生できない場合用）'
            : count + 'パートに分割' + (convMode === 'compress' ? '圧縮' : '変換') + '(' + plan.modeLabel + ' / 合計 ' + fmtSize(totalSize) + (convMode === 'compress' && currentFile ? ' / 約' + Math.max(0, Math.round((1 - totalSize / currentFile.size) * 100)) + '%削減' : '') + ' / ' + fmtElapsed(Date.now() - startTime) + ')' + (note ? ' ' + note : '');
          partsList.innerHTML = '';
          resultParts.forEach(function (pt, idx) {
            if (!pt.url) pt.url = URL.createObjectURL(pt.blob);
            var wrap = document.createElement('div');
            wrap.className = asBackup ? 'part-item compact' : 'part-item';
            var vid = null;
            var vidBtn = null;
            if (!asBackup) {
              vid = document.createElement('video');
              vid.className = 'preview';
              vid.controls = true;
              vid.playsInline = true;
              if (lazyPartPreviews) {
                // No src yet: this part's preview loads only if
                // the user taps its button, one part at a time.
                vid.preload = 'none';
                vid.classList.add('hidden');
                vidBtn = document.createElement('button');
                vidBtn.type = 'button';
                vidBtn.className = 'btn-block';
                vidBtn.style.marginBottom = '10px';
                vidBtn.textContent = 'パート ' + (idx + 1) + ' のプレビュー';
                (function (v, b, url) {
                  b.addEventListener('click', function () {
                    b.classList.add('hidden');
                    v.classList.remove('hidden');
                    v.src = url;
                    try { v.load(); } catch (e) {}
                  });
                })(vid, vidBtn, pt.url);
              } else {
                vid.preload = 'metadata';
                vid.src = pt.url;
              }
            }
            var nameEl = document.createElement('p');
            nameEl.className = 'part-name';
            nameEl.textContent = pt.name;
            var meta = document.createElement('p');
            meta.className = 'part-meta';
            meta.textContent = fmtSize(pt.blob.size) + ' / ' + pt.verify;
            var row = document.createElement('div');
            row.className = 'btn-row';
            // Same size rule as the single result: a part over
            // SHARE_LIMIT gets download as its ONLY (primary)
            // save path — no share button is created for it.
            // Parts are normally tens of MB, so this is a
            // belt-and-braces guard.
            var partLarge = pt.blob.size > SHARE_LIMIT;
            var dl = document.createElement('a');
            dl.href = pt.url;
            dl.setAttribute('download', pt.name);
            if (partLarge) {
              dl.className = 'btn btn-primary';
              dl.textContent = 'Download';
              row.appendChild(dl);
            } else {
              var shareB = document.createElement('button');
              shareB.type = 'button';
              shareB.className = 'btn-primary';
              shareB.textContent = 'Share';
              shareB.addEventListener('click', function () { shareBlobFile(pt.blob, pt.name, null); });
              dl.className = 'btn';
              dl.textContent = 'Download';
              row.appendChild(shareB);
              row.appendChild(dl);
            }
            if (vidBtn) wrap.appendChild(vidBtn);
            if (vid) wrap.appendChild(vid);
            wrap.appendChild(nameEl);
            wrap.appendChild(meta);
            wrap.appendChild(row);
            partsList.appendChild(wrap);
          });
        }

        function cleanupParts() {
          resultParts.forEach(function (pt) { if (pt.url) URL.revokeObjectURL(pt.url); });
          resultParts = [];
          if (partsList) partsList.innerHTML = '';
          if (partsResult) partsResult.classList.add('hidden');
          if (singleResult) singleResult.classList.remove('hidden');
        }

        cancelBtn.addEventListener('click', function () {
          if (!busy) return;
          cancelled = true;
          loadSeq++;
          engineLoadPromise = null;
          engineProgressListeners = [];
          stopTimer();
          try { if (ffmpeg) ffmpeg.terminate(); } catch (e) {}
          ffmpeg = null;
          loaded = false;
          preparedInput = null; // the mount/chunks die with the worker
          busy = false;
          segState = null;
          segmenting = false;
          cleanupParts();
          plan = null;
          probedInfo = null;
          modePicker.classList.add('hidden');
          $('compPanel').classList.add('hidden');
          progressPanel.classList.add('hidden');
          probeBtn.classList.remove('hidden');
          probeBtn.disabled = false;
          probeBtn.textContent = 'Analyze';
          convertBtn.classList.add('hidden');
          convertBtn.disabled = false;
          $('rowMode').classList.add('hidden');
          showError('キャンセルしました');
        });

        /* ---------------- save layout by size ----------------
           One rule, applied to the joined/single result AND to
           every part alike: over SHARE_LIMIT the download anchor
           is the primary (and only) save path and the share
           button is not rendered at all — a control that crashes
           the page when tapped must not stay tappable. At or
           below the limit, share is primary and download is the
           secondary path, as before. */

        function applySingleSaveLayout(size) {
          if (size > SHARE_LIMIT) {
            shareBtn.classList.add('hidden');
            downloadBtn.classList.add('btn-primary');
            downloadBtn.textContent = 'Download';
            largeSaveNote.classList.remove('hidden');
            saveNote.classList.add('hidden');
          } else {
            shareBtn.classList.remove('hidden');
            shareBtn.disabled = false;
            downloadBtn.classList.remove('btn-primary');
            downloadBtn.textContent = 'Download';
            largeSaveNote.classList.add('hidden');
            saveNote.classList.remove('hidden');
          }
        }

        function resetSaveLayout() {
          shareBtn.classList.remove('hidden');
          shareBtn.disabled = false;
          downloadBtn.classList.remove('btn-primary');
          downloadBtn.textContent = 'Download';
          largeSaveNote.classList.add('hidden');
          saveNote.classList.remove('hidden');
        }

        /* ---------------- OPFS backup of the result ----------------
           After a conversion completes, the result parts are
           copied into the Origin Private File System so that a
           crash at save time (e.g. the share sheet killing the
           page) no longer loses the conversion: on the next
           page open the backup is offered for restore. Writes
           stream the Blob chunk by chunk (Blob.stream() reader
           → OPFS writable), so the whole file never sits in
           memory. OPFS is best-effort only: where it is
           unavailable (older Safari, in-app browsers) the
           backup is silently skipped and everything behaves
           exactly as before. Nothing here ever throws into the
           conversion flow. */

        var OPFS_DIR = 'mpg-mp4-backup-v1';
        var backupMetaCache = null;

        function opfsSupported() {
          return !!(navigator.storage && navigator.storage.getDirectory);
        }
        function opfsDir(create) {
          return navigator.storage.getDirectory().then(function (root) {
            return root.getDirectoryHandle(OPFS_DIR, { create: !!create });
          });
        }
        // Stream one Blob into OPFS without loading it whole.
        function opfsWriteBlob(dir, name, blob) {
          return dir.getFileHandle(name, { create: true }).then(function (fh) {
            return fh.createWritable().then(function (w) {
              function fail(err) {
                return Promise.resolve().then(function () { return w.abort(); }).catch(function () {}).then(function () { throw err; });
              }
              if (blob.stream) {
                var reader = blob.stream().getReader();
                function pump() {
                  return reader.read().then(function (r) {
                    if (r.done) return w.close();
                    return w.write(r.value).then(pump);
                  });
                }
                return pump().catch(fail);
              }
              // No Blob.stream(): copy in bounded 8MB slices.
              var SLICE = 8 * 1024 * 1024;
              var off = 0;
              function step() {
                if (off >= blob.size) return w.close();
                var end = Math.min(blob.size, off + SLICE);
                return blob.slice(off, end).arrayBuffer().then(function (buf) {
                  off = end;
                  return w.write(new Uint8Array(buf)).then(step);
                });
              }
              return step().catch(fail);
            });
          });
        }
        function opfsWriteText(dir, name, text) {
          return dir.getFileHandle(name, { create: true }).then(function (fh) {
            return fh.createWritable().then(function (w) {
              return w.write(text).then(function () { return w.close(); });
            });
          });
        }
        function deleteOpfsBackup() {
          backupMetaCache = null;
          if (!opfsSupported()) return Promise.resolve();
          return navigator.storage.getDirectory().then(function (root) {
            return root.removeEntry(OPFS_DIR, { recursive: true });
          }).catch(function () {});
        }
        function setBackupSavedUI() {
          backupStatus.textContent = '端末内に退避済み — 次回開いたときに復元できます';
          backupStatus.classList.remove('hidden');
          deleteBackupBtn.classList.remove('hidden');
        }
        // Save the just-finished result. Segmented results save
        // their parts (the joined file is rebuilt from them on
        // restore by the same index merge); a single-file result
        // saves the one Blob. meta.json is written LAST, so its
        // presence means a complete backup. Never rejects.
        // Backup is insurance, never part of the critical path:
        // it runs in idle time AFTER the result is on screen, so it
        // cannot delay the result display or the share / download
        // buttons. (It was already fire-and-forget; this also moves
        // its disk I/O off the moment the user reaches for Save.)
        function scheduleBackupToOpfs() {
          var run = function () { saveBackupToOpfs(); };
          if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 4000 });
          else setTimeout(run, 1500);
        }
        function saveBackupToOpfs() {
          if (!opfsSupported()) return Promise.resolve();
          var kind, items;
          if (resultParts.length) {
            kind = 'parts';
            items = resultParts.map(function (pt) {
              return { blob: pt.blob, name: pt.name, verify: pt.verify, duration: pt.duration };
            });
          } else if (resultBlob) {
            kind = 'single';
            items = [{ blob: resultBlob, name: outputName, verify: '', duration: null }];
          } else {
            return Promise.resolve();
          }
          var meta = {
            version: 1,
            kind: kind,
            outputName: outputName,
            modeLabel: (plan && plan.modeLabel) || '',
            savedAt: Date.now(),
            parts: items.map(function (it, i) {
              return { file: 'data' + i + '.mp4', name: it.name, size: it.blob.size, verify: it.verify || '', duration: (it.duration != null ? it.duration : null) };
            })
          };
          // Clear any older backup first so stale part files
          // from a previous, longer conversion cannot survive.
          return deleteOpfsBackup().then(function () {
            return opfsDir(true);
          }).then(function (dir) {
            var chain = Promise.resolve();
            items.forEach(function (it, i) {
              chain = chain.then(function () { return opfsWriteBlob(dir, 'data' + i + '.mp4', it.blob); });
            });
            return chain.then(function () {
              return opfsWriteText(dir, 'meta.json', JSON.stringify(meta));
            });
          }).then(function () {
            backupMetaCache = meta;
            setBackupSavedUI();
          }).catch(function () {
            // Backup is insurance only — a failure changes
            // nothing about the result already on screen.
            return deleteOpfsBackup();
          });
        }
        function readBackupMeta() {
          if (backupMetaCache) return Promise.resolve(backupMetaCache);
          return opfsDir(false).then(function (dir) {
            return dir.getFileHandle('meta.json');
          }).then(function (fh) {
            return fh.getFile();
          }).then(function (f) {
            return f.text();
          }).then(function (text) {
            var meta = JSON.parse(text);
            if (!meta || !meta.parts || !meta.parts.length) throw new Error('no backup');
            backupMetaCache = meta;
            return meta;
          });
        }
        function checkBackupOnLoad() {
          if (!opfsSupported()) return;
          readBackupMeta().then(function (meta) {
            var total = 0;
            meta.parts.forEach(function (p) { total += p.size || 0; });
            backupInfo.textContent = meta.outputName + ' / ' + meta.parts.length + 'パート / 合計 ' + fmtSize(total);
            backupPanel.classList.remove('hidden');
          }).catch(function () {
            backupPanel.classList.add('hidden');
          });
        }

        /* ---------------- result actions ---------------- */

        function cleanupResult(keepNew) {
          if (resultURL && !keepNew) { URL.revokeObjectURL(resultURL); resultURL = null; }
          if (!keepNew) {
            resultBlob = null;
            preview.removeAttribute('src');
            try { preview.load(); } catch (e) {}
            preview.classList.remove('hidden');
            previewError.classList.add('hidden');
            previewLoadBtn.classList.add('hidden');
            previewSkippedNote.classList.add('hidden');
            resetSaveLayout();
          }
        }

        // Result preview setup. Small results load into the
        // <video> right away, as before. A result over
        // PREVIEW_AUTOLOAD_LIMIT (1GB) is NOT loaded at all:
        // the video stays empty and hidden, and only the
        // "タップでプレビューを表示" button is shown — the
        // object URL is assigned to the video only when the
        // user explicitly taps it. Displaying the result and
        // saving it therefore never depend on Safari being
        // able to preview a GB-scale Blob.
        function setupResultPreview(blobSize) {
          previewError.classList.add('hidden');
          if (blobSize > PREVIEW_AUTOLOAD_LIMIT) {
            preview.removeAttribute('src');
            try { preview.load(); } catch (e) {}
            preview.classList.add('hidden');
            previewLoadBtn.classList.remove('hidden');
            previewSkippedNote.classList.remove('hidden');
          } else {
            preview.classList.remove('hidden');
            previewLoadBtn.classList.add('hidden');
            previewSkippedNote.classList.add('hidden');
            preview.src = resultURL;
          }
        }

        previewLoadBtn.addEventListener('click', function () {
          if (!resultURL) return;
          previewSkippedNote.classList.add('hidden');
          previewLoadBtn.classList.add('hidden');
          preview.classList.remove('hidden');
          preview.src = resultURL;
          try { preview.load(); } catch (e) {}
        });

        preview.addEventListener('error', function () {
          if (preview.getAttribute('src')) previewError.classList.remove('hidden');
        });
        preview.addEventListener('loadedmetadata', function () {
          previewError.classList.add('hidden');
        });

        // Primary save path: build the File inside the click gesture and
        // hand it to the share sheet (in-app browsers often ignore
        // <a download>). Falls back to the download link when file sharing
        // is not supported.
        function shareBlobFile(blob, name, fallbackAnchor) {
          if (!blob) return;
          // Hard guard, independent of which buttons are shown:
          // a file over the share limit never reaches
          // navigator.share — on iOS that hand-off itself is
          // what kills the page. Use the download path instead.
          if (blob.size > SHARE_LIMIT) {
            if (fallbackAnchor) fallbackAnchor.click();
            else showError('大きいファイルは Download で保存してください');
            return;
          }
          var file = null;
          try { file = new File([blob], name, { type: 'video/mp4' }); } catch (e) { file = null; }
          if (file && navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
            navigator.share({ files: [file], title: name }).catch(function (err) {
              if (err && err.name !== 'AbortError') {
                // A share failure is ONLY a share failure: the
                // converted / joined file above stays exactly as
                // it is, and the download button remains usable.
                showError('共有に失敗しました(変換は完了しています)。Download から保存してください。\n' + (err && err.message ? err.message : err));
              }
            });
          } else if (fallbackAnchor) {
            fallbackAnchor.click();
          }
        }

        shareBtn.addEventListener('click', function () {
          shareBlobFile(resultBlob, outputName, downloadBtn);
        });

        /* ---------------- OPFS backup: restore / discard ---------------- */

        // Rebuild the result screen from the OPFS backup. Part
        // files come back as File objects (disk-backed Blobs —
        // nothing is read into memory), the joined single MP4
        // is rebuilt with the same moov index merge used after
        // conversion, and saving follows the same size rule as
        // a fresh result (applySingleSaveLayout / per-part
        // layout in renderPartsResult).
        async function restoreBackup() {
          if (busy) return;
          hideError();
          restoreBtn.disabled = true;
          restoreBtn.textContent = '復元しています…';
          try {
            var meta = await readBackupMeta();
            var dir = await opfsDir(false);
            cleanupResult(false);
            cleanupParts();
            plan = null;
            probedInfo = null;
            outputName = meta.outputName || 'output.mp4';
            infoPanel.classList.add('hidden');
            progressPanel.classList.add('hidden');
            if (meta.kind === 'single') {
              var sfh = await dir.getFileHandle(meta.parts[0].file);
              var sfile = await sfh.getFile();
              if (!sfile || sfile.size === 0) throw new Error('退避データが空でした');
              resultBlob = sfile;
              resultURL = URL.createObjectURL(resultBlob);
              previewError.classList.add('hidden');
              setupResultPreview(resultBlob.size);
              downloadBtn.href = resultURL;
              downloadBtn.setAttribute('download', outputName);
              $('outName').textContent = outputName;
              $('outSize').textContent = fmtSize(resultBlob.size);
              $('outMode').textContent = meta.modeLabel || '—';
              $('outVerify').textContent = '退避データから復元しました';
              $('outTime').textContent = '—';
              applySingleSaveLayout(resultBlob.size);
              singleResult.classList.remove('hidden');
              partsResult.classList.add('hidden');
            } else {
              var restored = [];
              for (var i = 0; i < meta.parts.length; i++) {
                var pfh = await dir.getFileHandle(meta.parts[i].file);
                var pfile = await pfh.getFile();
                if (!pfile || pfile.size === 0) throw new Error('パート ' + (i + 1) + ' の退避データが空でした');
                restored.push({
                  name: meta.parts[i].name,
                  blob: pfile,
                  url: null,
                  duration: meta.parts[i].duration,
                  verify: meta.parts[i].verify || '退避データから復元しました'
                });
              }
              resultParts = restored;
              plan = { modeLabel: meta.modeLabel || '', modeKey: '', videoCodec: '', audioCodec: null, videoCopy: false, audioCopy: false, duration: null, args: [], detail: '', quality: '' };
              startTime = Date.now();
              var joined = false;
              var joinNote = '';
              if (resultParts.length > 1) {
                try {
                  var joinRes = await joinPartsByMoovMerge(resultParts);
                  if (joinRes && joinRes.blob && joinRes.blob.size > 0) {
                    resultBlob = joinRes.blob;
                    resultURL = URL.createObjectURL(resultBlob);
                    previewError.classList.add('hidden');
                    setupResultPreview(resultBlob.size);
                    downloadBtn.href = resultURL;
                    downloadBtn.setAttribute('download', outputName);
                    $('outName').textContent = outputName;
                    $('outSize').textContent = fmtSize(resultBlob.size);
                    $('outMode').textContent = meta.modeLabel || '—';
                    $('outVerify').textContent = '合格(索引の構造検証) — ' + resultParts.length + 'パートを連結 / 長さ ' + fmtDuration(joinRes.duration);
                    $('outTime').textContent = '—';
                    applySingleSaveLayout(resultBlob.size);
                    singleResult.classList.remove('hidden');
                    joined = true;
                  } else {
                    joinNote = '連結できませんでした（' + (lastJoinReason || '結合した索引の検証に失敗しました') + '）。パート別に表示します。';
                  }
                } catch (joinErr) {
                  joinNote = '連結できませんでした（' + (joinErr && joinErr.message ? joinErr.message : '結合した索引の検証に失敗しました') + '）。パート別に表示します。';
                }
              } else {
                // A one-part backup IS the whole video already.
                var only = resultParts[0];
                resultBlob = only.blob;
                resultURL = URL.createObjectURL(resultBlob);
                previewError.classList.add('hidden');
                setupResultPreview(resultBlob.size);
                downloadBtn.href = resultURL;
                downloadBtn.setAttribute('download', outputName);
                $('outName').textContent = outputName;
                $('outSize').textContent = fmtSize(resultBlob.size);
                $('outMode').textContent = meta.modeLabel || '—';
                $('outVerify').textContent = only.verify || '退避データから復元しました';
                $('outTime').textContent = '—';
                applySingleSaveLayout(resultBlob.size);
                singleResult.classList.remove('hidden');
                joined = true;
              }
              renderPartsResult(resultParts.length, joined, joinNote);
            }
            backupPanel.classList.add('hidden');
            setBackupSavedUI();
            resultPanel.classList.remove('hidden');
            resultPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          } catch (e) {
            showError('前回の変換結果を復元できませんでした。\n' + (e && e.message ? e.message : e));
          }
          restoreBtn.disabled = false;
          restoreBtn.textContent = '復元する';
        }
        restoreBtn.addEventListener('click', restoreBackup);

        function discardBackupUI() {
          deleteOpfsBackup().then(function () {
            backupPanel.classList.add('hidden');
            backupStatus.classList.add('hidden');
            backupStatus.textContent = '';
            deleteBackupBtn.classList.add('hidden');
          });
        }
        discardBackupBtn.addEventListener('click', discardBackupUI);
        deleteBackupBtn.addEventListener('click', discardBackupUI);

        // Offer any backup left by a previous (possibly crashed)
        // session as soon as the page opens.
        checkBackupOnLoad();
        cleanupOldEngineCaches();
        scheduleEnginePreload();

        function resetAll() {
          cleanupResult(false);
          cleanupParts();
          if (stagedProbeInput) { stagedProbeInput = false; deleteFileSafe(inputName); }
          $('rowLarge').classList.add('hidden');
          currentFile = null;
          preparedInput = null;
          plan = null;
          probedInfo = null;
          modePicker.classList.add('hidden');
          $('compPanel').classList.add('hidden');
          infoPanel.classList.add('hidden');
          resultPanel.classList.add('hidden');
          progressPanel.classList.add('hidden');
          hideError();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        againBtn.addEventListener('click', resetAll);
        resetBtn.addEventListener('click', function () { if (!busy) resetAll(); });

        /* ============================================================
           Fixed stage + pinch zoom (video / image editors)
           The stage box is sized by CSS from the viewport only
           (--stage-h); the media is contain-fitted into it
           (letterboxed, centred) whatever its resolution or
           aspect. Pinch / double-tap / Ctrl+wheel zoom and
           one-finger pan only transform the display layer
           (1x fit .. 8x) — editing coordinates and export are
           unaffected. Pointer handling runs in the capture phase
           so a second finger can take over as a pinch before the
           editor's own one-finger handlers see it; a claimed
           single finger (image editing gestures) is left to the
           editor, whose coordinate conversion reads the canvas's
           transformed bounding rect and therefore already
           includes the zoom.
           ============================================================ */
        function makeStageZoom(opts) {
          var stage = opts.stage, layer = opts.layer, mediaBox = opts.mediaBox;
          var scale = 1, tx = 0, ty = 0;
          var fit = { x: 0, y: 0, w: 0, h: 0, sw: 0, sh: 0 };
          var pointers = {}, pointerCount = 0;
          var mode = null; // 'single' | 'pinch' | 'dead'
          var single = null, pinch = null, claimed = false;
          var lastTap = null, tapTimer = 0;

          function clampPan() {
            if (scale <= 1.0001) { scale = 1; tx = 0; ty = 0; return; }
            if (!fit.sw || !fit.sh) return;
            var w = fit.w * scale, h = fit.h * scale;
            var left = tx + fit.x * scale, top = ty + fit.y * scale;
            // Keep the media covering the stage where it is
            // larger than the stage (with a small overscroll
            // margin so edge handles stay grabbable); centre it
            // where it is smaller, so it can never be panned away.
            var M = 16;
            left = w <= fit.sw ? (fit.sw - w) / 2 : Math.min(M, Math.max(fit.sw - w - M, left));
            top = h <= fit.sh ? (fit.sh - h) / 2 : Math.min(M, Math.max(fit.sh - h - M, top));
            tx = left - fit.x * scale;
            ty = top - fit.y * scale;
          }
          function apply() {
            clampPan();
            layer.style.transform = (scale <= 1.0001 && tx === 0 && ty === 0)
              ? 'none'
              : 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
            stage.style.setProperty('--zoom', String(scale));
            stage.classList.toggle('zoomed', scale > 1.001);
          }
          function layout() {
            var sw = stage.clientWidth, sh = stage.clientHeight;
            if (!sw || !sh) return; // hidden tab: keep state, RO refires when shown
            var aspect = opts.getAspect ? opts.getAspect() : 0;
            if (!aspect || !isFinite(aspect) || aspect <= 0) aspect = sw / sh;
            var w = sw, h = w / aspect;
            if (h > sh) { h = sh; w = h * aspect; }
            fit = { x: (sw - w) / 2, y: (sh - h) / 2, w: w, h: h, sw: sw, sh: sh };
            mediaBox.style.left = fit.x + 'px';
            mediaBox.style.top = fit.y + 'px';
            mediaBox.style.width = fit.w + 'px';
            mediaBox.style.height = fit.h + 'px';
            mediaBox.style.right = 'auto';
            mediaBox.style.bottom = 'auto';
            apply();
          }
          function zoomAt(fx, fy, next) {
            layout();
            next = Math.max(1, Math.min(8, next));
            var cx = (fx - tx) / scale, cy = (fy - ty) / scale;
            scale = next;
            tx = fx - cx * scale;
            ty = fy - cy * scale;
            apply();
          }
          function reset() {
            scale = 1; tx = 0; ty = 0;
            lastTap = null;
            clearTimeout(tapTimer);
            layer.style.transform = 'none';
            stage.style.setProperty('--zoom', '1');
            stage.classList.remove('zoomed');
            stage.classList.remove('panning');
            layout();
          }
          function stagePos(e) {
            var r = stage.getBoundingClientRect();
            return { x: e.clientX - r.left, y: e.clientY - r.top };
          }
          function isControl(e) {
            return !!(e.target && e.target.closest && e.target.closest('button, a, input, select, label'));
          }
          function pointerPts() {
            return Object.keys(pointers).map(function (k) { return pointers[k]; });
          }

          stage.addEventListener('pointerdown', function (e) {
            if (isControl(e)) return;
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            if (pointers[e.pointerId]) return;
            layout();
            pointers[e.pointerId] = stagePos(e);
            pointerCount++;
            if (pointerCount === 2) {
              // Pinch takes over: cancel any one-finger edit /
              // pending tap, and keep this pointer away from the
              // editor's own handlers.
              mode = 'pinch';
              claimed = false;
              clearTimeout(tapTimer);
              lastTap = null;
              if (opts.onPinchStart) opts.onPinchStart();
              var pts = pointerPts();
              pinch = {
                d: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
                midX: (pts[0].x + pts[1].x) / 2,
                midY: (pts[0].y + pts[1].y) / 2,
                scale: scale, tx: tx, ty: ty
              };
              try { stage.setPointerCapture(e.pointerId); } catch (err) {}
              stage.classList.add('panning');
              e.preventDefault();
              e.stopPropagation();
              return;
            }
            if (pointerCount > 2) {
              mode = 'dead';
              e.preventDefault();
              e.stopPropagation();
              return;
            }
            mode = 'single';
            claimed = opts.claimSingle ? !!opts.claimSingle(e) : false;
            if (opts.onFirstPointerDown) opts.onFirstPointerDown(e, claimed);
            var p = pointers[e.pointerId];
            single = { id: e.pointerId, x: p.x, y: p.y, tx: tx, ty: ty, time: Date.now(), moved: false };
            if (!claimed) {
              try { stage.setPointerCapture(e.pointerId); } catch (err) {}
              e.preventDefault();
            }
          }, true);

          stage.addEventListener('pointermove', function (e) {
            if (!pointers[e.pointerId]) return;
            pointers[e.pointerId] = stagePos(e);
            if (mode === 'pinch') {
              if (!pinch || pointerCount < 2) return;
              var pts = pointerPts();
              var d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
              var midX = (pts[0].x + pts[1].x) / 2, midY = (pts[0].y + pts[1].y) / 2;
              if (pinch.d > 0) {
                // Zoom about the moving midpoint: the content
                // point under the starting midpoint stays under
                // the current midpoint (zoom + pan in one).
                var next = Math.max(1, Math.min(8, pinch.scale * d / pinch.d));
                var cx = (pinch.midX - pinch.tx) / pinch.scale;
                var cy = (pinch.midY - pinch.ty) / pinch.scale;
                scale = next;
                tx = midX - cx * scale;
                ty = midY - cy * scale;
                apply();
              }
              e.preventDefault();
              return;
            }
            if (mode === 'single' && single && e.pointerId === single.id) {
              var p = pointers[e.pointerId];
              var dx = p.x - single.x, dy = p.y - single.y;
              if (Math.hypot(dx, dy) > 10) single.moved = true;
              if (!claimed && scale > 1 && single.moved) {
                tx = single.tx + dx;
                ty = single.ty + dy;
                stage.classList.add('panning');
                apply();
                e.preventDefault();
              }
            }
          });

          function endPointer(e) {
            if (!pointers[e.pointerId]) return;
            delete pointers[e.pointerId];
            pointerCount--;
            if (mode === 'pinch' || mode === 'dead') {
              // The remaining finger must not jump into a pan or
              // an edit: the gesture is dead until all fingers lift.
              if (pointerCount === 0) {
                mode = null; pinch = null; single = null;
                stage.classList.remove('panning');
              } else {
                mode = 'dead';
              }
              return;
            }
            if (mode !== 'single' || !single || e.pointerId !== single.id) return;
            var start = single;
            mode = null; single = null; claimed = false;
            stage.classList.remove('panning');
            if (e.type === 'pointercancel') return;
            var p = stagePos(e);
            var quick = Date.now() - start.time < 500;
            var still = Math.hypot(p.x - start.x, p.y - start.y) < 12;
            if (!quick || !still) { lastTap = null; return; }
            var now = Date.now();
            if (lastTap && now - lastTap.time < 350 &&
                Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 48) {
              // Double-tap: fit <-> 2.5x about the tap point.
              clearTimeout(tapTimer);
              lastTap = null;
              if (scale > 1.01) reset();
              else zoomAt(p.x, p.y, 2.5);
              return;
            }
            lastTap = { x: p.x, y: p.y, time: now };
            clearTimeout(tapTimer);
            if (opts.onTap) {
              // Delayed so a double-tap zoom does not also fire
              // the single-tap action (video play/pause).
              tapTimer = setTimeout(function () { lastTap = null; opts.onTap(); }, 320);
            } else {
              tapTimer = setTimeout(function () { lastTap = null; }, 400);
            }
          }
          stage.addEventListener('pointerup', endPointer);
          stage.addEventListener('pointercancel', endPointer);

          // PC: Ctrl/Cmd + wheel zooms about the cursor; plain
          // wheel keeps scrolling the page.
          stage.addEventListener('wheel', function (e) {
            if (!e.ctrlKey && !e.metaKey) return;
            e.preventDefault();
            var p = stagePos(e);
            var dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
            zoomAt(p.x, p.y, scale * Math.exp(-dy * 0.0015));
          }, { passive: false });
          // Safari's proprietary pinch must not zoom the page.
          ['gesturestart', 'gesturechange'].forEach(function (ev) {
            stage.addEventListener(ev, function (e) { e.preventDefault(); });
          });

          if (window.ResizeObserver) {
            new ResizeObserver(function () { layout(); }).observe(stage);
          }
          window.addEventListener('resize', layout);
          window.addEventListener('orientationchange', layout);
          layout();

          return {
            reset: reset,
            refresh: layout,
            zoomAt: zoomAt,
            getScale: function () { return scale; }
          };
        }

        /* ============================================================
           Video editor tab
           Shares EVERYTHING with the converter: the same FFmpeg
           instance (loadFFmpeg / engine cache / preload), the same
           helpers (probeAccessiblePath, parseStreams via logBuffer,
           shareBlobFile with its iOS size guard). No second engine
           is ever loaded.
           ============================================================ */

        var tabConvert = $('tabConvert'), tabEdit = $('tabEdit'), tabImage = $('tabImage');
        var viewConvert = $('viewConvert'), viewEdit = $('viewEdit'), viewImage = $('viewImage');
        function showTab(name) {
          viewConvert.classList.toggle('hidden', name !== 'convert');
          viewEdit.classList.toggle('hidden', name !== 'edit');
          viewImage.classList.toggle('hidden', name !== 'image');
          tabConvert.classList.toggle('active', name === 'convert');
          tabEdit.classList.toggle('active', name === 'edit');
          tabImage.classList.toggle('active', name === 'image');
          tabConvert.setAttribute('aria-selected', name === 'convert' ? 'true' : 'false');
          tabEdit.setAttribute('aria-selected', name === 'edit' ? 'true' : 'false');
          tabImage.setAttribute('aria-selected', name === 'image' ? 'true' : 'false');
          if (name !== 'edit' && edVideo) { try { edVideo.pause(); } catch (e) {} }
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        tabConvert.addEventListener('click', function () { showTab('convert'); });
        tabEdit.addEventListener('click', function () { showTab('edit'); });
        tabImage.addEventListener('click', function () { showTab('image'); });

        var edDrop = $('edDrop'), edFileInput = $('edFileInput');
        var edPanel = $('edPanel'), edVideo = $('edVideo'), edPreviewError = $('edPreviewError');
        var edZoom = null; // fixed-stage pinch zoom, set up with the transport below
        var edErrorBox = $('edErrorBox');
        var edProgressPanel = $('edProgressPanel'), edProgressTitle = $('edProgressTitle');
        var edBarFill = $('edBarFill'), edStatusText = $('edStatusText'), edStatusSub = $('edStatusSub');
        var edExportBtn = $('edExportBtn'), edCancelBtn = $('edCancelBtn');
        var edResultPanel = $('edResultPanel'), edOutVideo = $('edOutVideo');
        var edShareBtn = $('edShareBtn'), edDownloadBtn = $('edDownloadBtn'), edAgainBtn = $('edAgainBtn');
        var edBright = $('edBright'), edBrightVal = $('edBrightVal');
        var edContrast = $('edContrast'), edContrastVal = $('edContrastVal');
        var edSat = $('edSat'), edSatVal = $('edSatVal');
        var edTemp = $('edTemp'), edTempVal = $('edTempVal');
        var edSharp = $('edSharp'), edSharpVal = $('edSharpVal');
        var edExposure = $('edExposure'), edExposureVal = $('edExposureVal');
        var edClarity = $('edClarity'), edClarityVal = $('edClarityVal');
        var edHdr = $('edHdr'), edHdrVal = $('edHdrVal');
        var edPreset1Btn = $('edPreset1'), edPreset1Bright = $('edPreset1Bright'), edPreset1BrightVal = $('edPreset1BrightVal');
        var edSpeedRange = $('edSpeed'), edSpeedVal = $('edSpeedVal');
        var edSpeed = 1; // speed of the segment currently under the playhead (preview), 0.1 .. 10
        var edLoopBtn = $('edLoopBtn');

        var ED_OK_EXT = ['mp4', 'mov', 'm4v', 'ts', 'm2ts', 'mts', 'mpg', 'mpeg', 'vob', 'm2v', 'webm', 'mkv', 'avi', '3gp'];
        var edFile = null, edExt = '', edURL = null, edDuration = 0;
        var edDurFixTried = false; // duration=Infinity seek-to-end fix attempted for this file
        // Heavy/long sources (big file, long runtime, >1080p, or
        // high bitrate) get a lighter preview path: fewer filmstrip
        // thumbnails, generated later and never while the preview
        // is playing, so the second decoder cannot starve playback
        // on a phone. The preview itself always plays the File's
        // Object URL directly; nothing is read into memory.
        function edIsHeavy() {
          if (!edFile) return false;
          if (edFile.size > 200 * 1024 * 1024) return true;
          if (edDuration > 600) return true;
          if (edVideo.videoWidth * edVideo.videoHeight > 1920 * 1080) return true;
          if (edDuration > 0 && edFile.size * 8 / edDuration > 25e6) return true;
          return false;
        }
        var edLoop = false; // loop is opt-in; playback stops at the end by default
        /* ---- preview proxy ----
           Heavy/long sources and formats the browser cannot
           decode natively get a lightweight H.264 preview proxy
           (<=720p, regular keyframes, faststart) generated in
           the background; preview and filmstrip switch to it
           when ready. Export always uses the ORIGINAL file, so
           editing quality never changes. This is the structural
           fix for heavy/long previews stalling or stuttering:
           the preview element then decodes a small, seekable
           stream instead of the full-resolution original. */
        var edProxyStatus = $('edProxyStatus');
        var edProxyURL = null, edProxyState = 'none'; // none|generating|ready|failed
        var edProxyRunId = 0, edProxyProgressFor = null;
        var edNativeBad = false, edMetaTimer = 0;
        var edProxySwap = null; // {time, wasPlaying} while swapping src
        function edPreviewSrc() { return edProxyURL || edURL; }
        function edProxyShow(text) {
          if (!edProxyStatus) return;
          if (text) { edProxyStatus.textContent = text; edProxyStatus.classList.remove('hidden'); }
          else edProxyStatus.classList.add('hidden');
        }
        function edCancelProxyGen() {
          if (edProxyState !== 'generating') return;
          edProxyRunId++;
          edProxyState = 'none';
          edProxyShow(null);
          loadSeq++;
          engineLoadPromise = null;
          engineProgressListeners = [];
          try { if (ffmpeg) ffmpeg.terminate(); } catch (e) {}
          ffmpeg = null;
          loaded = false;
        }
        function edResetProxyState() {
          edCancelProxyGen();
          edProxyRunId++;
          if (edMetaTimer) { clearTimeout(edMetaTimer); edMetaTimer = 0; }
          if (edProxyURL) { URL.revokeObjectURL(edProxyURL); edProxyURL = null; }
          edProxyState = 'none';
          edNativeBad = false;
          edProxySwap = null;
          edProxyShow(null);
        }
        function edEnsureProxyProgressHook() {
          if (ffmpeg && edProxyProgressFor !== ffmpeg && typeof ffmpeg.on === 'function') {
            edProxyProgressFor = ffmpeg;
            ffmpeg.on('progress', function (e) {
              if (edProxyState !== 'generating' || edExporting) return;
              var p = e.progress;
              if (!isFinite(p)) return;
              p = Math.max(0, Math.min(1, p));
              edProxyShow('プレビュー用に軽量化中… ' + Math.round(p * 100) + '%（書き出しは元の画質のまま）');
            });
          }
        }
        function edProxyArgs(srcPath) {
          var very = (edDuration > 1800) || (edFile && edFile.size > 1024 * 1024 * 1024);
          var bw = very ? 854 : 1280, bh = very ? 480 : 720;
          var vf = "fps=30,scale='min(" + bw + ",iw)':'min(" + bh + ",ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2";
          var args = ['-y', '-i', srcPath, '-map', '0:v:0', '-map', '0:a:0?', '-vf', vf,
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', very ? '28' : '26', '-g', '60',
            '-pix_fmt', 'yuv420p', '-tag:v', 'avc1'];
          if (very) args.push('-maxrate', '1500k', '-bufsize', '3000k');
          args.push('-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-movflags', '+faststart', 'edproxy.mp4');
          return args;
        }
        function edStartProxy(reason) {
          if (!edFile || edProxyState === 'generating' || edProxyState === 'ready') return;
          var myRun = ++edProxyRunId;
          var file = edFile;
          edProxyState = 'generating';
          edProxyShow(reason === 'unplayable'
            ? 'この形式は直接再生できないため、プレビュー用に変換中…'
            : 'プレビュー用に軽量化中…（書き出しは元の画質のまま）');
          var mounted = false;
          loadFFmpeg(function () {})
            .then(function () {
              if (myRun !== edProxyRunId) throw new Error('__stale__');
              edEnsureProxyProgressHook();
              return edMountInput();
            })
            .then(function (srcPath) {
              mounted = true;
              if (myRun !== edProxyRunId) throw new Error('__stale__');
              if (edNativeBad && !edDuration) {
                return probeAccessiblePath(srcPath).then(function (info) {
                  if (myRun !== edProxyRunId) throw new Error('__stale__');
                  if (info && info.duration && isFinite(info.duration) && info.duration > 0) edInitDuration(info.duration);
                  return srcPath;
                });
              }
              return srcPath;
            })
            .then(function (srcPath) {
              if (myRun !== edProxyRunId) throw new Error('__stale__');
              return ffmpeg.exec(edProxyArgs(srcPath));
            })
            .then(function (code) {
              if (myRun !== edProxyRunId) throw new Error('__stale__');
              if (code !== 0) throw new Error('proxy encode failed: ' + code);
              return ffmpeg.readFile('edproxy.mp4');
            })
            .then(function (data) {
              if (myRun !== edProxyRunId || edFile !== file) throw new Error('__stale__');
              var srcBytes = data instanceof Uint8Array ? data : new Uint8Array(data);
              var plainCopy = new Uint8Array(srcBytes.length);
              plainCopy.set(srcBytes);
              var blob = new Blob([plainCopy], { type: 'video/mp4' });
              if (!blob.size) throw new Error('proxy empty');
              edProxyURL = URL.createObjectURL(blob);
              edProxyState = 'ready';
              edSwapToProxy();
              edProxyShow('軽量プレビューで再生中（書き出しは元の画質）');
              edScheduleStripRebuild(150);
            })
            .catch(function (err) {
              if (myRun !== edProxyRunId) return;
              edProxyState = 'failed';
              if (edNativeBad && !edDuration) {
                edProxyShow(null);
                showEdError('この動画はプレビュー用に変換できませんでした。対応していない形式の可能性があります。');
              } else {
                edProxyShow('軽量化に失敗したため、元の動画で再生します');
              }
            })
            .then(function () {
              deleteFileSafe('edproxy.mp4');
              if (mounted) edUnmountInput();
            });
        }
        function edSwapToProxy() {
          if (!edProxyURL) return;
          var wasPlaying = !edVideo.paused && !edVideo.ended;
          var t = edVideo.currentTime || 0;
          edProxySwap = { time: t, wasPlaying: wasPlaying };
          edVideo.src = edProxyURL;
          var done = false;
          function finish() {
            if (done) return; done = true;
            edVideo.removeEventListener('seeked', finish);
            edPreviewSegIdx = -1;
            edApplyPreview();
            edSyncPlayhead();
            if (edProxySwap && edProxySwap.wasPlaying) edVideo.play().catch(function () {});
            edProxySwap = null;
          }
          edVideo.addEventListener('seeked', finish);
          setTimeout(finish, 4000);
          // The loadedmetadata handler seeks to the preserved time.
        }
        /* Kept segments ONLY, in timeline order: [{start, end,
           setting}] in SOURCE seconds. Deleting a segment removes
           it from this list, so it disappears from the timeline,
           the preview and playback at once; Undo restores it.
           The timeline lays these out packed with no gaps, and
           every on-screen time is EDIT time (cumulative kept
           length), converted to/from source time in one place
           (edEditToSource / edSourceToEdit). */
        var edSegs = [];
        var edPreviewSegIdx = -1; // segment index currently applied to the preview
        var edSelectedSeg = -1;   // selected segment index, -1 = none
        var edExporting = false, edCancelled = false, edRunId = 0;
        var edResultBlob = null, edResultURL = null, edOutName = 'edited.mp4', edOutDuration = 0;
        var edProgressFor = null;

        function showEdError(msg) { edErrorBox.textContent = msg; edErrorBox.classList.remove('hidden'); }
        function hideEdError() { edErrorBox.classList.add('hidden'); edErrorBox.textContent = ''; }
        function edFmtT(sec) {
          if (!isFinite(sec) || sec == null || sec < 0) sec = 0;
          var m = Math.floor(sec / 60), s = sec - m * 60;
          return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
        }
        function edParseT(str) {
          str = String(str == null ? '' : str).trim();
          if (!str) return null;
          var parts = str.split(':'), v = 0;
          for (var i = 0; i < parts.length; i++) {
            var n = parseFloat(parts[i]);
            if (!isFinite(n)) return null;
            v = v * 60 + n;
          }
          return v;
        }
        function f3(x) { return (Math.round(x * 1000) / 1000).toFixed(3); }
        function edCheckCancel() { if (edCancelled) throw new Error('__cancelled__'); }

        /* ---- per-segment settings model ----
           Each kept segment owns its own
           {bright,contrast,sat,temp,sharp,speed} in seg.setting.
           Split duplicates the parent setting to both children;
           boundary drag moves no settings (they stay attached to
           their side). */
        function edDefSeg() { return { bright: 0, contrast: 0, sat: 0, temp: 0, sharp: 0, clarity: 0, exposure: 0, hdr: 0, preset1: false, preset1Bright: 1, speed: 1 }; }
        function edCopySeg(s) { s = s || {}; return { bright: s.bright || 0, contrast: s.contrast || 0, sat: s.sat || 0, temp: s.temp || 0, sharp: s.sharp || 0, clarity: s.clarity || 0, exposure: s.exposure || 0, hdr: s.hdr || 0, preset1: !!s.preset1, preset1Bright: isFinite(s.preset1Bright) ? Math.max(0, Math.min(10, s.preset1Bright)) : 1, speed: (s.speed && isFinite(s.speed)) ? s.speed : 1 }; }
        function edMakeSeg(start, end, setting) { return { start: start, end: end, setting: edCopySeg(setting || edDefSeg()) }; }
        function edCopySegs(segs) {
          return (segs || []).map(function (g) { return edMakeSeg(g.start, g.end, g.setting); });
        }
        function edEnsureSegSettings() {
          if (!Array.isArray(edSegs)) edSegs = [];
          for (var i = 0; i < edSegs.length; i++) {
            if (!edSegs[i].setting) edSegs[i].setting = edDefSeg();
          }
        }
        var edFallbackSetting = edDefSeg(); // before any file loads
        function edSegSetting(idx) {
          edEnsureSegSettings();
          if (!edSegs.length) return edFallbackSetting;
          if (idx == null || idx < 0) idx = 0;
          if (idx >= edSegs.length) idx = edSegs.length - 1;
          return edSegs[idx].setting;
        }
        function edSelIdx() {
          var n = edSegCount();
          if (edSelectedSeg >= 0 && edSelectedSeg < n) return edSelectedSeg;
          var idx = (edDuration && n) ? edSegIndexAt(edVideo.currentTime || 0) : 0;
          edSelectedSeg = idx;
          return idx;
        }
        function edPreviewIdx() { return (edDuration && edSegs.length) ? edSegIndexAt(edVideo.currentTime || 0) : edSelIdx(); }
        function edSegAdjIsDefault(s) { return !s || (s.bright === 0 && s.contrast === 0 && s.sat === 0 && s.temp === 0 && s.sharp === 0 && (s.clarity || 0) === 0 && (s.exposure || 0) === 0 && (s.hdr || 0) === 0 && !s.preset1); }
        function edSegIsModified(s) { return !!s && (!edSegAdjIsDefault(s) || s.speed !== 1); }
        function edAllSegsDefault() {
          edEnsureSegSettings();
          for (var i = 0; i < edSegs.length; i++) if (edSegIsModified(edSegs[i].setting)) return false;
          return true;
        }
        function edSegRangeText(idx) {
          // Edit-time range, matching the timeline the user sees.
          if (idx < 0 || idx >= edSegs.length) return '';
          var a = edSegEditStart(idx);
          return '区間 ' + (idx + 1) + ' · ' + edFmtT(a) + ' – ' + edFmtT(a + edSegLen(idx));
        }
        function edUpdateSegTargetInfo() {
          var eff = (edSelectedSeg >= 0 && edSelectedSeg < edSegCount()) ? edSelectedSeg : ((edDuration && edSegs.length) ? edSegIndexAt(edVideo.currentTime || 0) : 0);
          var txt = edDuration ? edSegRangeText(eff) : '';
          var aEl = $('edAdjSegInfo'); if (aEl) aEl.textContent = txt;
          var sEl = $('edSpeedSegInfo'); if (sEl) sEl.textContent = txt;
        }
        /* ---- プリセット1 video preview ----
           A CSS filter:url() reference to an SVG feComponentTransfer
           table does not take effect on <video> in iOS Safari (the
           whole filter declaration is dropped, so nothing changed
           at all), so the preset preview draws each frame into an
           overlay canvas and applies the combined LUT to the pixels
           directly — the same table the image bake and the video
           export use. The other adjustment sliders keep their CSS
           filter, applied to the canvas instead of the video, so
           the order (preset first, then the sliders) is preserved.
           The canvas long edge is capped at 960px to keep the
           per-frame pixel loop light on a phone; export is
           unaffected. ---- */
        var edPresetCanvas = $('edPresetCanvas');
        var edPresetCtx = null;
        var edPresetRaf = 0;
        var edPresetDirty = false;
        var edPresetRetries = 0;
        var edPresetLastT = -1;
        var edPresetLut = null;
        var edPresetLutBright = null;
        function edPresetDrawFrame() {
          var vw = edVideo.videoWidth, vh = edVideo.videoHeight;
          if (!vw || !vh || edVideo.readyState < 2 || !edPresetLut) return false;
          var scale = Math.min(1, 960 / Math.max(vw, vh));
          var w = Math.max(2, Math.round(vw * scale));
          var h = Math.max(2, Math.round(vh * scale));
          if (edPresetCanvas.width !== w || edPresetCanvas.height !== h) {
            edPresetCanvas.width = w;
            edPresetCanvas.height = h;
          }
          if (!edPresetCtx) edPresetCtx = edPresetCanvas.getContext('2d', { willReadFrequently: true });
          edPresetCtx.drawImage(edVideo, 0, 0, w, h);
          var img = edPresetCtx.getImageData(0, 0, w, h);
          var d = img.data, lut = edPresetLut;
          for (var i = 0; i < d.length; i += 4) {
            d[i] = lut[d[i]];
            d[i + 1] = lut[d[i + 1]];
            d[i + 2] = lut[d[i + 2]];
          }
          edPresetCtx.putImageData(img, 0, 0);
          return true;
        }
        function edPresetLoop() {
          edPresetRaf = 0;
          if (edPresetCanvas.classList.contains('hidden')) return;
          var t = edVideo.currentTime || 0;
          if (edPresetDirty || Math.abs(t - edPresetLastT) > 0.001) {
            if (edPresetDrawFrame()) {
              edPresetDirty = false;
              edPresetRetries = 0;
              edPresetLastT = t;
            } else if (edPresetDirty && ++edPresetRetries < 180) {
              // Frame not decodable yet (just loaded / seeking):
              // keep retrying briefly instead of leaving the
              // unprocessed video showing.
              edPresetRaf = requestAnimationFrame(edPresetLoop);
              return;
            }
          }
          if (!edVideo.paused && !edVideo.ended) {
            edPresetRaf = requestAnimationFrame(edPresetLoop);
          }
        }
        function edPresetStartPreview(bright) {
          var b = preset1Bright(bright);
          if (edPresetLutBright !== b) {
            edPresetLut = preset1CombinedLUT(b);
            edPresetLutBright = b;
          }
          edPresetCanvas.classList.remove('hidden');
          edPresetDirty = true;
          edPresetRetries = 0;
          if (!edPresetRaf) edPresetRaf = requestAnimationFrame(edPresetLoop);
        }
        function edPresetStopPreview() {
          if (edPresetRaf) cancelAnimationFrame(edPresetRaf);
          edPresetRaf = 0;
          edPresetDirty = false;
          edPresetCanvas.classList.add('hidden');
          edPresetCanvas.style.filter = '';
        }
        // Playback starting (or a seek landing) while the overlay
        // is up must restart the frame loop / redraw the still.
        edVideo.addEventListener('play', function () {
          if (!edPresetCanvas.classList.contains('hidden') && !edPresetRaf) {
            edPresetDirty = true;
            edPresetRaf = requestAnimationFrame(edPresetLoop);
          }
        });
        edVideo.addEventListener('seeked', function () {
          if (!edPresetCanvas.classList.contains('hidden')) {
            edPresetDirty = true;
            edPresetRetries = 0;
            if (!edPresetRaf) edPresetRaf = requestAnimationFrame(edPresetLoop);
          }
        });
        function edApplyPreview() {
          if (!edFile || !edDuration) { edVideo.style.filter = ''; edPresetStopPreview(); return; }
          var idx = edPreviewIdx();
          edPreviewSegIdx = idx;
          var s = edSegSetting(idx);
          if (edSegAdjIsDefault(s)) {
            edVideo.style.filter = '';
            edPresetStopPreview();
          } else {
            // Gain/contrast come from the shared LUT parameters
            // (exposure folds into the brightness gain exactly).
            // HDR has no CSS curve, so its preview is an
            // approximation: a touch more gain, flattened
            // contrast, lifted saturation. Clarity is
            // export-only, like sharpness.
            var f = adjLUTParams(s.bright, s.contrast, s.exposure, s.hdr);
            var parts = [];
            var gain = f.gain * (1 + f.hdrK * 0.05);
            if (Math.abs(gain - 1) > 0.001) parts.push('brightness(' + gain.toFixed(3) + ')');
            // CSS contrast()/saturate() reject negative
            // factors (an invalid declaration would drop the
            // whole filter), so the preview clamps at 0 —
            // flat grey / monochrome — while the LUT and the
            // export invert beyond -100 as the slider asks.
            var cF = Math.max(0, f.contrast * (1 - f.hdrK * 0.18));
            if (Math.abs(cF - 1) > 0.001) parts.push('contrast(' + cF.toFixed(3) + ')');
            var satF = Math.max(0, adjSatFactor(s.sat, s.hdr));
            if (Math.abs(satF - 1) > 0.001) parts.push('saturate(' + satF.toFixed(3) + ')');
            if (s.temp > 0) parts.push('sepia(' + (s.temp / 100 * 0.45).toFixed(3) + ')');
            else if (s.temp < 0) parts.push('hue-rotate(' + (s.temp * 0.12).toFixed(1) + 'deg) saturate(' + (1 + s.temp / 400).toFixed(3) + ')');
            if (s.preset1) {
              // Preset pixels come from the overlay canvas; the
              // slider filter goes on the canvas (after the
              // preset), and the video underneath stays plain.
              edVideo.style.filter = '';
              edPresetStartPreview(s.preset1Bright);
              edPresetCanvas.style.filter = parts.join(' ');
            } else {
              edPresetStopPreview();
              edVideo.style.filter = parts.join(' ');
            }
          }
          edSpeed = s.speed;
          try { edVideo.playbackRate = s.speed; edVideo.defaultPlaybackRate = s.speed; } catch (e) {}
        }
        function edSyncSegPanel() {
          edEnsureSegSettings();
          var idx = edSelIdx();
          var s = edSegSetting(idx);
          edBright.value = String(s.bright);
          edContrast.value = String(s.contrast);
          edSat.value = String(s.sat);
          edTemp.value = String(s.temp);
          edSharp.value = String(s.sharp);
          edExposure.value = String(s.exposure || 0);
          edClarity.value = String(s.clarity || 0);
          edHdr.value = String(s.hdr || 0);
          edPreset1Bright.value = String(preset1Bright(s.preset1Bright));
          edPreset1Btn.classList.toggle('active', !!s.preset1);
          edPreset1Btn.setAttribute('aria-pressed', s.preset1 ? 'true' : 'false');
          edSpeedRange.value = edSliderFromSpeed(s.speed);
          edBrightVal.textContent = (s.bright > 0 ? '+' : '') + s.bright;
          edContrastVal.textContent = (s.contrast > 0 ? '+' : '') + s.contrast;
          edSatVal.textContent = (s.sat > 0 ? '+' : '') + s.sat;
          edTempVal.textContent = (s.temp > 0 ? '+' : '') + s.temp;
          edSharpVal.textContent = (s.sharp > 0 ? '+' : '') + s.sharp;
          edExposureVal.textContent = ((s.exposure || 0) > 0 ? '+' : '') + (s.exposure || 0);
          edClarityVal.textContent = ((s.clarity || 0) > 0 ? '+' : '') + (s.clarity || 0);
          edHdrVal.textContent = ((s.hdr || 0) > 0 ? '+' : '') + (s.hdr || 0);
          edPreset1BrightVal.textContent = preset1Bright(s.preset1Bright).toFixed(1);
          edSpeedVal.textContent = s.speed.toFixed(2) + 'x';
          var chips = $('edSpeedChips').querySelectorAll('[data-speed]');
          for (var i = 0; i < chips.length; i++) {
            chips[i].classList.toggle('active', Math.abs(parseFloat(chips[i].getAttribute('data-speed')) - s.speed) < 0.01);
          }
          edUpdateSegTargetInfo();
          edApplyPreview();
        }

        /* ---- brightness mapping (ONE shared definition) ----
           The video preview's CSS filter composition IS the
           brightness specification for the whole app (v0.0.8):
           the image editor's bake and the video export reproduce
           exactly what the preview shows, instead of each using
           its own curve (the old gamma-based bake/export washed
           blacks out to grey and looked nothing like the
           preview). The slider (-100..+500) maps to a
           brightness+contrast pair: brightness multiplies, and
           the paired contrast eases off as brightness rises, so
           shadows lift while highlights roll off into white.
           Up to +100 the pair is EXACTLY the original preview
           one (1.55 x 0.80 at +100), so existing habits carry
           over. Above +100 an ease-out extension (quick at
           first, flattening towards the top) takes the pair to
           3.20 x 0.55 at +500. */
        function edBrightnessMap(v) {
          if (v <= 100) {
            var t = v / 100;
            if (t >= -1) {
              return {
                previewBrightness: t >= 0 ? 1 + 0.55 * t : 1 + 0.50 * t,
                previewContrast: t >= 0 ? 1 - 0.20 * t : 1 - 0.10 * t
              };
            }
            // -100..-200: the linear pair would reach a zero
            // gain at -200, so ease instead — the gain halves
            // again (0.5 -> 0.25) and contrast eases to 1.20,
            // continuous with the -100 point (0.5 / 1.10).
            var u = (-v - 100) / 100;
            return {
              previewBrightness: 0.5 * Math.pow(0.5, u),
              previewContrast: 1.10 + 0.10 * u
            };
          }
          var u = (v - 100) / 400;              // 0..1 across +100..+500
          var c = 1 - (1 - u) * (1 - u);        // ease-out: fine low, flattening high
          return {
            previewBrightness: 1.55 + 1.65 * c, // → 3.20 at +500
            previewContrast: 0.80 - 0.25 * c    // → 0.55 at +500
          };
        }
        /* ---- brightness+contrast LUT (ONE shared definition) ----
           The exact composition edApplyPreview() puts on the
           <video> element, as a 256-entry per-channel table:
             brightness(previewBrightness)
               -> contrast(previewContrast * (1 + contrast/100))
           i.e. the user's contrast slider MULTIPLIES the paired
           preview contrast (it does not replace it), applied
           after the brightness multiply, around the CSS pivot
           0.5, with NO clamp between the two steps (only the
           final result clamps to 0..255 — that is why midtones
           reach flat white at high brightness instead of
           stopping at the contrast ceiling). Two preview
           details are mirrored so the table matches the CSS
           string bit for bit: the factors are rounded to the
           3 decimals the CSS carries, and a combined contrast
           within 0.001 of 1 is omitted there, so it is 1 here.
           The table is computed in the normalized 0..1 domain
           CSS filters use, which also reproduces the preview's
           rounding at .5 boundaries (brightness +100 maps
           black to 25, not 26). Reference outputs for inputs
           [0,30,55,128,200,240]: +100 -> [25,63,94,184,255,255],
           +300 -> [49,101,143,255,255,255],
           +500 -> [57,110,154,255,255,255].
           Consumers: imAdjProcess() (image preview AND bake)
           uses the table directly; the video export feeds the
           same factors to FFmpeg lutrgb (see edAdjFiltersFor),
           whose expression is this same formula. */
        function brightContrastFactors(bright, contrast) {
          var m = edBrightnessMap(bright);
          var pb = bright !== 0 ? Number(m.previewBrightness.toFixed(3)) : 1;
          var cF = (bright !== 0 ? m.previewContrast : 1) * (1 + contrast / 100);
          cF = Math.abs(cF - 1) > 0.001 ? Number(cF.toFixed(3)) : 1;
          return { brightness: pb, contrast: cF };
        }
        // Adjustment LUT parameters (ONE shared definition):
        // exposure is a photographic gain 2^(EV), EV =
        // exposure/50 (-2..+2 stops), folded into the CSS
        // brightness multiplier so the video preview shows it
        // exactly; HDR (0..100) adds a tone curve that lifts
        // shadows and rolls off highlights (dynamic-range
        // compression toward the midtones, endpoints fixed,
        // monotonic) plus local contrast and saturation
        // handled by the callers. The combined gain is rounded
        // to the 3 decimals the CSS string carries, keeping
        // LUT == preview bit for bit on the gain/contrast part.
        // HDR slider (-200..200) -> tone-curve strength. The
        // sine curve stays monotonic only while its strength
        // k keeps the derivative positive: k <= ~1.6 on the
        // positive side (midtones) and k >= ~-1.0 on the
        // negative side (shadows), so beyond +-100 the
        // strength saturates toward those limits instead of
        // inverting bands. Within +-100, k = hdr/100 exactly
        // as before. Negative HDR is the inverse look:
        // crushed shadows, expanded highlights.
        function hdrCurveK(hdr) {
          hdr = Math.max(-200, Math.min(200, hdr || 0));
          if (hdr >= 0) return hdr <= 100 ? hdr / 100 : 1 + (hdr - 100) / 100 * 0.55;
          return hdr >= -100 ? hdr / 100 : -1 + (hdr + 100) / 100 * 0.03;
        }
        function adjLUTParams(bright, contrast, exposure, hdr) {
          var f = brightContrastFactors(bright, contrast);
          var gain = Number((f.brightness * Math.pow(2, (exposure || 0) / 50)).toFixed(3));
          return { gain: gain, contrast: f.contrast, hdrK: hdrCurveK(hdr) };
        }
        function hdrToneCurve(t, k) {
          // t in 0..1. Lifts shadows, compresses highlights,
          // fixes 0, 0.5 and 1; derivative stays positive.
          return t + k * 0.6 * Math.sin(Math.PI * t) * (0.5 - t);
        }
        function brightContrastLUT(bright, contrast, exposure, hdr) {
          var f = adjLUTParams(bright, contrast, exposure, hdr);
          var lut = new Uint8ClampedArray(256);
          for (var i = 0; i < 256; i++) {
            var v = ((i / 255) * f.gain - 0.5) * f.contrast + 0.5;
            if (f.hdrK !== 0) v = hdrToneCurve(Math.max(0, Math.min(1, v)), f.hdrK);
            // Uint8ClampedArray assignment clamps and rounds.
            lut[i] = v * 255;
          }
          return lut;
        }
        // Saturation factor shared by preview, image bake and
        // export: the saturation slider times the HDR look's
        // saturation lift.
        function adjSatFactor(sat, hdr) {
          var f = (1 + (sat || 0) / 100) * (1 + Math.max(-200, Math.min(200, hdr || 0)) / 100 * 0.15);
          // FFmpeg eq saturation accepts -3..3; clamp here so
          // preview, image bake and export agree at extremes.
          return Math.max(-3, Math.min(3, f));
        }
        // Local-contrast (clarity) amount shared by the image
        // pixel routine and the video export's large-radius
        // unsharp: the clarity slider plus the HDR look's
        // local contrast.
        function adjClarityAmount(clarity, hdr) {
          var amt = (clarity || 0) / 100 * 1.2 + Math.max(-200, Math.min(200, hdr || 0)) / 100 * 0.9;
          // Clamped to what FFmpeg's unsharp accepts, so the
          // image routine and the video export agree.
          return Math.max(-1.9, Math.min(2.4, amt));
        }
        // Sharpness amount (negative = blur), clamped to
        // FFmpeg unsharp's luma range for the same reason.
        function adjSharpAmount(sharp) {
          return Math.max(-1.9, Math.min(3, (sharp || 0) / 100 * 1.5));
        }

        /* ---- プリセット1 (preset 1): a fixed per-channel tone
           curve (the 256-entry LUT below, applied identically to
           R, G and B; alpha untouched) followed by its own
           brightness multiplier (0..10, step 0.1, default 1 —
           the CSS brightness() of the original: 1 = unchanged,
           0 = black, 2 = double, clamped at 255). It runs FIRST,
           before every other adjustment slider, so with the other
           sliders at 0 the result is exactly
           clamp(round(LUT[v] * brightness)) per channel.
           Consumers: the image routine applies preset1CombinedLUT
           before the shared adjustment LUT; the video export folds
           the same table into its lutrgb expression (preset1Expr);
           the video preview draws frames through the same combined
           table into an overlay canvas (edPresetDrawFrame). ---- */
        var PRESET1_LUT = new Uint8ClampedArray([0,0,0,0,0,0,0,0,0,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,2,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,4,4,4,4,4,4,4,4,4,4,4,4,5,5,5,5,5,5,5,5,5,6,6,6,6,6,6,6,6,6,7,7,7,7,7,7,7,8,8,8,8,8,8,9,9,9,9,9,10,10,10,10,10,10,11,11,11,11,12,12,12,12,12,13,13,13,13,14,14,14,15,15,15,15,16,16,16,17,17,17,17,18,18,18,19,19,19,20,20,20,21,21,22,22,22,23,23,24,24,24,25,25,26,26,26,27,27,28,28,29,29,30,30,31,31,32,32,33,33,34,34,35,35,36,36,37,37,38,39,39,40,40,41,42,42,43,43,44,45,45,46,47,47,48,49,49,50,51,52,52,53,54,54,55,56,57,58,58,59,60,61,62,62,63,64,65,67,70,74,79,84,90,96,103,110,118,126,134,143,152,161,170,179,188,197,206,215,224,232,240,248,255]);
        function preset1Bright(x) {
          x = parseFloat(x);
          return isFinite(x) ? Math.max(0, Math.min(10, x)) : 1;
        }
        function preset1CombinedLUT(bright) {
          var b = preset1Bright(bright);
          var lut = new Uint8ClampedArray(256);
          for (var i = 0; i < 256; i++) lut[i] = PRESET1_LUT[i] * b;
          return lut;
        }
        // The combined table as an FFmpeg lutrgb expression in
        // `val`: the table is monotonic, so it is exactly the sum
        // of its step increments, diff * gte(val, threshold).
        function preset1Expr(bright) {
          var lut = preset1CombinedLUT(bright);
          var terms = [];
          for (var v = 1; v < 256; v++) {
            var diff = lut[v] - lut[v - 1];
            if (diff > 0) terms.push(diff + '*gte(val,' + v + ')');
          }
          if (!terms.length) return '0';
          // Balanced parentheses: a flat 90-term sum (brightness
          // 1) exceeds FFmpeg's expression parser recursion.
          var joinBalanced = function (lo, hi) {
            if (hi - lo === 1) return terms[lo];
            var mid = (lo + hi) >> 1;
            return '(' + joinBalanced(lo, mid) + '+' + joinBalanced(mid, hi) + ')';
          };
          return joinBalanced(0, terms.length);
        }
        /* ---- 調整 (adjust): brightness / contrast / saturation /
           temperature / sharpness. Preview composes ONE CSS filter
           from the brightness map (unchanged) × contrast × saturate,
           plus a sepia/hue approximation for temperature; sharpness
           is export-only. Export reproduces brightness+contrast
           with the shared LUT via lutrgb, then saturation (eq),
           colortemperature and unsharp as before. ---- */
        function edAdjValues() {
          // Adjustment of the SELECTED segment (panels edit only it).
          var s = edSegSetting(edSelIdx());
          return { bright: s.bright, contrast: s.contrast, sat: s.sat, temp: s.temp, sharp: s.sharp, clarity: s.clarity || 0, exposure: s.exposure || 0, hdr: s.hdr || 0, preset1: !!s.preset1, preset1Bright: preset1Bright(s.preset1Bright) };
        }
        function edAdjIsDefault(a) {
          return a.bright === 0 && a.contrast === 0 && a.sat === 0 && a.temp === 0 && a.sharp === 0 && (a.clarity || 0) === 0 && (a.exposure || 0) === 0 && (a.hdr || 0) === 0 && !a.preset1;
        }
        function edApplyBrightness() {
          // Sliders are the view of the selected segment: write
          // through to it, refresh labels/badges, and re-apply the
          // preview from the segment under the playhead.
          var s = edSegSetting(edSelIdx());
          s.bright = parseInt(edBright.value, 10) || 0;
          s.contrast = parseInt(edContrast.value, 10) || 0;
          s.sat = parseInt(edSat.value, 10) || 0;
          s.temp = parseInt(edTemp.value, 10) || 0;
          s.sharp = parseInt(edSharp.value, 10) || 0;
          s.exposure = parseInt(edExposure.value, 10) || 0;
          s.clarity = parseInt(edClarity.value, 10) || 0;
          s.hdr = parseInt(edHdr.value, 10) || 0;
          s.preset1Bright = preset1Bright(edPreset1Bright.value);
          edBrightVal.textContent = (s.bright > 0 ? '+' : '') + s.bright;
          edContrastVal.textContent = (s.contrast > 0 ? '+' : '') + s.contrast;
          edSatVal.textContent = (s.sat > 0 ? '+' : '') + s.sat;
          edTempVal.textContent = (s.temp > 0 ? '+' : '') + s.temp;
          edSharpVal.textContent = (s.sharp > 0 ? '+' : '') + s.sharp;
          edExposureVal.textContent = (s.exposure > 0 ? '+' : '') + s.exposure;
          edClarityVal.textContent = (s.clarity > 0 ? '+' : '') + s.clarity;
          edHdrVal.textContent = (s.hdr > 0 ? '+' : '') + s.hdr;
          edPreset1BrightVal.textContent = s.preset1Bright.toFixed(1);
          edPreset1Btn.classList.toggle('active', !!s.preset1);
          edPreset1Btn.setAttribute('aria-pressed', s.preset1 ? 'true' : 'false');
          edRenderSplitUI();
          edApplyPreview();
        }
        [edBright, edContrast, edSat, edTemp, edSharp, edExposure, edClarity, edHdr, edPreset1Bright].forEach(function (el) {
          el.addEventListener('input', edApplyBrightness);
        });
        edPreset1Btn.addEventListener('click', function () {
          edHistPush();
          var s = edSegSetting(edSelIdx());
          s.preset1 = !s.preset1;
          edApplyBrightness();
        });
        $('edAdjustReset').addEventListener('click', function () {
          if (edAdjIsDefault(edAdjValues())) return;
          edHistPush();
          edBright.value = '0'; edContrast.value = '0'; edSat.value = '0'; edTemp.value = '0'; edSharp.value = '0'; edExposure.value = '0'; edClarity.value = '0'; edHdr.value = '0';
          edPreset1Bright.value = '1';
          edSegSetting(edSelIdx()).preset1 = false;
          edApplyBrightness();
        });

        /* ---- speed (0.1x .. 10x, log-scale slider) ---- */
        function edSpeedFromSlider(v) { return Math.pow(10, (parseInt(v, 10) || 0) / 100); }
        function edSliderFromSpeed(s) { return String(Math.round(100 * Math.log(s) / Math.LN10)); }
        function edApplySpeed() {
          // Slider is the view of the SELECTED segment's speed.
          var s = edSegSetting(edSelIdx());
          s.speed = Math.max(0.1, Math.min(10, edSpeedFromSlider(edSpeedRange.value)));
          edSpeedVal.textContent = s.speed.toFixed(2) + 'x';
          var chips = $('edSpeedChips').querySelectorAll('[data-speed]');
          for (var i = 0; i < chips.length; i++) {
            chips[i].classList.toggle('active', Math.abs(parseFloat(chips[i].getAttribute('data-speed')) - s.speed) < 0.01);
          }
          edRenderSplitUI();
          edApplyPreview();
        }
        edSpeedRange.addEventListener('input', edApplySpeed);
        $('edSpeedChips').addEventListener('click', function (e) {
          var b = e.target && e.target.closest ? e.target.closest('[data-speed]') : null;
          if (!b) return;
          var s = parseFloat(b.getAttribute('data-speed'));
          if (!isFinite(s)) return;
          if (Math.abs(s - edSegSetting(edSelIdx()).speed) >= 0.01) edHistPush();
          edSpeedRange.value = edSliderFromSpeed(s);
          edApplySpeed();
        });
        // atempo accepts only a limited range per stage, so split
        // the factor into n stages of speed^(1/n), each within
        // 0.5..2.0 — the product is exactly the requested speed
        // (0.1x -> 4 stages of ~0.5623, 10x -> 4 stages of ~1.7783).
        function edAtempoChain(speed) {
          if (speed === 1) return [];
          var n = Math.max(1, Math.ceil(Math.abs(Math.log(speed) / Math.LN2)));
          var per = Math.pow(speed, 1 / n);
          var out = [];
          for (var i = 0; i < n; i++) out.push('atempo=' + per.toFixed(5));
          return out;
        }

        /* ============================================================
           CapCut-style timeline / transport / tool panels
           The timeline is the primary control: the filmstrip,
           playhead, boundary markers and segment overlays. It
           shows ONLY the kept segments, packed with no gaps in
           edit time; deleting a segment removes it from the
           timeline, preview, playback and export alike.
           ============================================================ */
        var edTlInner = $('edTlInner'), edStrip = $('edStrip');
        var edSegLayer = $('edSegLayer'), edSplitLayer = $('edSplitLayer');
        var edPlayhead = $('edPlayhead');
        var edPlayBtn = $('edPlayBtn'), edIcoPlay = $('edIcoPlay'), edIcoPause = $('edIcoPause');
        var edCurTime = $('edCurTime'), edTotTime = $('edTotTime');
        var edPanelAdjust = $('edPanelAdjust'), edPanelSpeed = $('edPanelSpeed');
        var edToolSplit = $('edToolSplit'), edToolDelete = $('edToolDelete'), edToolDeleteLabel = $('edToolDeleteLabel');
        var edToolAdjust = $('edToolAdjust'), edToolSpeed = $('edToolSpeed');
        var edTool = 'none';
        var edDrag = null;


        /* ---- segment model: kept segments packed, edit time ----
           edSegs holds ONLY the kept segments (source seconds).
           The timeline packs them with no gaps, so every
           on-screen time is EDIT time: cumulative kept length.
           edEditToSource / edSourceToEdit are the single
           conversion point between the two; scrubbing, stepping,
           splitting and the clock all work in edit time, so a
           deleted range can never be shown or played. */
        function edSegCount() { return edSegs.length; }
        function edSegLen(idx) {
          var g = edSegs[idx];
          return g ? Math.max(0, g.end - g.start) : 0;
        }
        function edSegEditStart(idx) {
          var a = 0;
          for (var i = 0; i < idx && i < edSegs.length; i++) a += edSegLen(i);
          return a;
        }
        function edEditDuration() { return edSegEditStart(edSegs.length); }
        // Source time -> segment index. A time inside a deleted
        // gap maps to the NEXT kept segment (where playback
        // resumes); past the last segment maps to the last.
        function edSegIndexAt(t) {
          for (var i = 0; i < edSegs.length; i++) {
            if (t < edSegs[i].end) return i;
          }
          return Math.max(0, edSegs.length - 1);
        }
        function edSourceToEdit(t) {
          var a = 0;
          for (var i = 0; i < edSegs.length; i++) {
            var g = edSegs[i];
            if (t <= g.start) return a;
            if (t < g.end) return a + (t - g.start);
            a += edSegLen(i);
          }
          return a;
        }
        // Edit time -> {idx, src}. A junction belongs to the
        // segment after it; the very end maps to the last
        // segment's end.
        function edEditToSource(et) {
          if (!edSegs.length) return { idx: 0, src: 0 };
          et = Math.max(0, Math.min(edEditDuration(), et));
          var a = 0;
          for (var i = 0; i < edSegs.length; i++) {
            var len = edSegLen(i);
            if (et < a + len) return { idx: i, src: edSegs[i].start + (et - a) };
            a += len;
          }
          var last = edSegs.length - 1;
          return { idx: last, src: edSegs[last].end };
        }
        function edSeekSource(src) {
          try { edVideo.currentTime = Math.max(0, Math.min(edDuration || src, src)); } catch (e) {}
        }
        // Seek by edit time. At the very end, land a hair before
        // the last segment's end so the frame shown is the last
        // KEPT frame, not the first deleted one after it.
        function edSeekEdit(et) {
          if (!edSegs.length) return;
          var m = edEditToSource(et);
          var src = m.src;
          if (et >= edEditDuration() - 0.0005) {
            src = Math.max(edSegs[m.idx].start, src - Math.min(0.01, edSegLen(m.idx) / 2));
          }
          edSeekSource(src);
        }
        // If the playhead sits in a deleted gap (after a delete,
        // Undo or Redo), move it to the junction: the next kept
        // segment's head, or the previous segment's tail when
        // the tail was deleted.
        function edEnsurePlayheadKept() {
          if (!edDuration || !edSegs.length) return;
          var t = edVideo.currentTime || 0;
          for (var i = 0; i < edSegs.length; i++) {
            if (t >= edSegs[i].start - 0.001 && t < edSegs[i].end - 0.0005) return;
          }
          for (var j = 0; j < edSegs.length; j++) {
            if (edSegs[j].start > t) { edSeekSource(edSegs[j].start); return; }
          }
          var last = edSegs[edSegs.length - 1];
          edSeekSource(Math.max(last.start, last.end - Math.min(0.01, edSegLen(edSegs.length - 1) / 2)));
        }
        // Kept ranges for export, merging segments that are
        // contiguous in the source (split-only edits stay one
        // full range, preserving the stream-copy fast path).
        function edKeptSegments() {
          var out = [];
          edSegs.forEach(function (g) {
            if (g.end - g.start < 0.001) return;
            var last = out[out.length - 1];
            if (last && Math.abs(g.start - last[1]) < 0.001) last[1] = g.end;
            else out.push([g.start, g.end]);
          });
          return out;
        }
        function edRenderSplitUI() {
          // Segment overlays + boundary markers, packed in edit
          // time: deleted segments are simply not here.
          while (edSplitLayer.firstChild) edSplitLayer.removeChild(edSplitLayer.firstChild);
          while (edSegLayer.firstChild) edSegLayer.removeChild(edSegLayer.firstChild);
          if (edDuration > 0 && edSegs.length) {
            edEnsureSegSettings();
            var a = 0;
            for (var i = 0; i < edSegs.length; i++) {
              var g = edSegs[i], len = edSegLen(i);
              var mod = edSegIsModified(g.setting);
              var seg = document.createElement('div');
              seg.className = 'tl-seg' + (mod ? ' modified' : '') + (i === edSelectedSeg ? ' selected' : '');
              seg.setAttribute('data-start', a);
              seg.setAttribute('data-end', a + len);
              seg.style.left = edX(a) + 'px';
              seg.style.width = Math.max(0, len * edPps) + 'px';
              var num = document.createElement('span');
              num.className = 'tl-seg-num';
              num.textContent = String(i + 1);
              seg.appendChild(num);
              if (mod) {
                var badge = document.createElement('span');
                badge.className = 'tl-seg-badge';
                badge.textContent = g.setting.speed !== 1 ? String(parseFloat(g.setting.speed.toFixed(2))) + 'x' : '調整';
                seg.appendChild(badge);
              }
              edSegLayer.appendChild(seg);
              a += len;
            }
            for (var k = 0; k + 1 < edSegs.length; k++) {
              var jt = edSegEditStart(k + 1);
              var hit = document.createElement('div');
              hit.className = 'tl-split-hit';
              hit.setAttribute('data-split-idx', String(k));
              hit.setAttribute('data-t', jt);
              hit.style.left = edX(jt) + 'px';
              var mk = document.createElement('div');
              mk.className = 'tl-split-mark';
              mk.style.left = '50%';
              hit.appendChild(mk);
              edSplitLayer.appendChild(hit);
            }
          }
          edTotTime.textContent = edFmtT(edDuration ? edEditDuration() : 0);
          edSyncDeleteBtn();
          if (edDuration) edUpdateSegTargetInfo();
        }
        /* ---- toolbar 削除 button: removes the selected segment
           from the edit entirely (Undo brings it back). Disabled
           when only one segment remains, so the edit can never
           be emptied. ---- */
        function edSyncDeleteBtn() {
          var has = !!edDuration && edSelectedSeg >= 0 && edSelectedSeg < edSegCount();
          edToolDelete.disabled = !has || edSegCount() <= 1 || edExporting;
          edToolDeleteLabel.textContent = '削除';
          edToolDelete.classList.remove('active');
        }
        edToolDelete.addEventListener('click', function () {
          edDeleteSeg(edSelectedSeg);
        });
        function edDeleteSeg(idx) {
          if (idx < 0 || idx >= edSegCount() || edExporting) return;
          if (edSegCount() <= 1) { showEdError('すべては削除できません'); return; }
          edHistPush();
          edSegs.splice(idx, 1);
          edSelectedSeg = Math.min(idx, edSegs.length - 1);
          hideEdError();
          // Playhead inside the deleted range moves to the
          // packed junction; the preview frame follows.
          edEnsurePlayheadKept();
          edPreviewSegIdx = -1;
          edRenderSplitUI();
          edSyncSegPanel();
          edLayoutTimeline();
          edSyncPlayhead();
          edScheduleStripRebuild();
        }
        function edDoSplit() {
          if (!edDuration || edExporting || !edSegs.length) return;
          var idx = edSegIndexAt(edVideo.currentTime || 0);
          var g = edSegs[idx];
          var t = Math.round((edVideo.currentTime || 0) * 10) / 10;
          if (t - g.start < 0.1 - 0.0005 || g.end - t < 0.1 - 0.0005) {
            showEdError('セグメントの端ギリギリでは分割できません');
            return;
          }
          edHistPush();
          // Both children inherit the parent segment's setting.
          edSegs.splice(idx, 1,
            edMakeSeg(g.start, t, g.setting),
            edMakeSeg(t, g.end, g.setting));
          edSelectedSeg = idx + 1;
          hideEdError();
          try { edVideo.pause(); } catch (e) {}
          edRenderSplitUI();
          edSyncSegPanel();
          edLayoutTimeline();
          edSyncPlayhead();
        }

        /* ============================================================
           Scrolling timeline (center-fixed playhead) + zoom + ruler,
           and Undo/Redo history for ALL edits (split, boundary
           move, segment delete, adjustment, speed). All timeline
           coordinates are EDIT time. The playhead stays at the
           viewport centre;
           the content layer scrolls under it. px-per-second
           (edPps) is set by pinch / +/- buttons between the fit
           zoom and 160 px/s.
           ============================================================ */
        var edTlContent = $('edTlContent'), edRuler = $('edRuler');
        var edBigPlay = $('edBigPlay'), edScrubTimeEl = $('edScrubTime');
        var edPps = 0, edFitPps = 0, edTlTx = 0, edStripTimer = null;
        var edTlW = 0, edPadV = 0, edLastClock = ''; // cached layout width/pad + clock text (no layout read per frame)
        var edScrubbing = false, edHistPendingSplit = null, edPendingSnap = null;
        var edScrubLastSeek = 0, edScrubPendingEt = null; // scrub seek throttle (heavy files)
        var edScrubTargetEt = null; // finger position during scrub: the timeline follows this, not the (lagging) video clock

        function edPad() { return edPadV || edTlInner.clientWidth / 2; }
        function edX(t) { return edPad() + t * edPps; }
        function edContentW() { return edPad() * 2 + edEditDuration() * edPps; }
        // Client x -> EDIT time under that point.
        function edTimeFromClientX(clientX) {
          var r = edTlInner.getBoundingClientRect();
          return Math.max(0, Math.min(edEditDuration(), (clientX - r.left - edTlTx - edPad()) / (edPps || 1)));
        }
        function edRenderRuler() {
          while (edRuler.firstChild) edRuler.removeChild(edRuler.firstChild);
          if (!edDuration || !edPps) return;
          var steps = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120];
          var step = steps[steps.length - 1];
          for (var i = 0; i < steps.length; i++) { if (steps[i] * edPps >= 56) { step = steps[i]; break; } }
          // Cap the tick count: zoomed in on a long video the
          // pps-based step alone would create thousands of DOM
          // nodes (edit duration / step), which janks the phone.
          while (edEditDuration() / step > 240) step *= 2;
          for (var t = 0; t <= edEditDuration() + 0.001; t += step) {
            var tick = document.createElement('div');
            tick.className = 'tl-tick';
            tick.style.left = edX(t) + 'px';
            var lab = document.createElement('span');
            lab.textContent = edFmtT(Math.round(t * 10) / 10);
            tick.appendChild(lab);
            edRuler.appendChild(tick);
          }
        }
        function edLayoutTimeline() {
          if (!edDuration || !edPps) return;
          edTlW = edTlInner.clientWidth;
          edPadV = edTlW / 2;
          var w = edContentW();
          edTlContent.style.width = w + 'px';
          edRuler.style.width = w + 'px';
          edStrip.style.left = edPad() + 'px';
          edStrip.style.width = (edEditDuration() * edPps) + 'px';
          var segs = edSegLayer.children;
          for (var i = 0; i < segs.length; i++) {
            var s0 = parseFloat(segs[i].getAttribute('data-start')), s1 = parseFloat(segs[i].getAttribute('data-end'));
            segs[i].style.left = edX(s0) + 'px';
            segs[i].style.width = Math.max(0, (s1 - s0) * edPps) + 'px';
          }
          var mks = edSplitLayer.children;
          for (var j = 0; j < mks.length; j++) {
            mks[j].style.left = edX(parseFloat(mks[j].getAttribute('data-t'))) + 'px';
          }
          edRenderRuler();
          edSyncTimeline();
        }
        var edResizeRaf = 0;
        window.addEventListener('resize', function () {
          if (!edDuration || edResizeRaf) return;
          edResizeRaf = requestAnimationFrame(function () {
            edResizeRaf = 0;
            edLayoutTimeline();
          });
        });
        function edSetZoom(pps, rebuildStrip) {
          if (!edDuration) return;
          var min = edFitPps || 2;
          edPps = Math.max(min, Math.min(160, pps));
          edLayoutTimeline();
          edSyncPlayhead();
          if (rebuildStrip) edZoomStripRefresh();
        }
        // After a zoom, heavy sources just rescale the existing
        // thumbnails (re-seeking the whole file per zoom step is
        // what starved the preview); light sources rebuild for a
        // denser strip as before.
        function edZoomStripRefresh() {
          if (edIsHeavy() && edRescaleStrip()) return;
          clearTimeout(edStripTimer);
          edStripTimer = setTimeout(edBuildFilmstrip, 280);
        }
        // Filmstrip thumbnails sample through the edit->source
        // mapping, so any structural change (delete, Undo/Redo,
        // boundary move) rebuilds them, debounced.
        function edScheduleStripRebuild(delayMs) {
          clearTimeout(edStripTimer);
          edStripTimer = setTimeout(edBuildFilmstrip, delayMs == null ? 200 : delayMs);
        }
        $('edZoomIn').addEventListener('click', function () { edSetZoom(edPps * 1.5, true); });
        $('edZoomOut').addEventListener('click', function () { edSetZoom(edPps / 1.5, true); });
        document.querySelector('.tl-zoom').addEventListener('pointerdown', function (e) { e.stopPropagation(); });

        /* ---- Undo / Redo (snapshot history) ---- */
        var edUndoStack = [], edRedoStack = [];
        function edSnapshot() {
          edEnsureSegSettings();
          return {
            // Whole segment composition: ranges + settings +
            // selection, so Undo restores a deleted segment at
            // its original position with its original setting.
            segs: edCopySegs(edSegs),
            sel: edSelectedSeg,
            bright: edBright.value,
            contrast: edContrast.value, sat: edSat.value,
            temp: edTemp.value, sharp: edSharp.value,
            exposure: edExposure.value, clarity: edClarity.value, hdr: edHdr.value,
            speed: edSpeedRange.value
          };
        }
        function edUpdateHistBtns() {
          $('edUndoBtn').disabled = !edUndoStack.length || edExporting;
          $('edRedoBtn').disabled = !edRedoStack.length || edExporting;
          edSyncDeleteBtn();
        }
        function edHistPush(pre) {
          edUndoStack.push(pre || edSnapshot());
          if (edUndoStack.length > 60) edUndoStack.shift();
          edRedoStack = [];
          edUpdateHistBtns();
        }
        function edHistRestore(s) {
          edSegs = edCopySegs(s.segs);
          edEnsureSegSettings();
          if (typeof s.sel === 'number') edSelectedSeg = s.sel;
          if (edSelectedSeg >= edSegCount()) edSelectedSeg = edSegCount() - 1;
          if (edSelectedSeg < 0 && edSegCount()) edSelectedSeg = 0;
          // Redoing a delete can strand the playhead in the
          // removed range; move it to the packed junction.
          edEnsurePlayheadKept();
          edPreviewSegIdx = -1;
          edRenderSplitUI();
          edSyncSegPanel();
          edLayoutTimeline();
          edSyncPlayhead();
          edScheduleStripRebuild();
          edUpdateHistBtns();
        }
        $('edUndoBtn').addEventListener('click', function () {
          if (!edUndoStack.length || edExporting) return;
          edRedoStack.push(edSnapshot());
          edHistRestore(edUndoStack.pop());
          edUpdateHistBtns();
        });
        $('edRedoBtn').addEventListener('click', function () {
          if (!edRedoStack.length || edExporting) return;
          edUndoStack.push(edSnapshot());
          edHistRestore(edRedoStack.pop());
          edUpdateHistBtns();
        });
        // Sliders: capture the pre-drag snapshot on pointerdown and
        // commit it to history when the drag ends ('change').
        [edBright, edContrast, edSat, edTemp, edSharp, edExposure, edClarity, edHdr, edPreset1Bright, edSpeedRange].forEach(function (el) {
          el.addEventListener('pointerdown', function () { edPendingSnap = edSnapshot(); });
          el.addEventListener('change', function () {
            if (edPendingSnap) { var p = edPendingSnap; edPendingSnap = null; edHistPush(p); }
          });
        });

        /* ---- preview tap play/pause + big play overlay + frame step ----
           Stage gestures: tap = play/pause (small movement only,
           delayed briefly so double-tap can zoom instead),
           pinch / double-tap / Ctrl+wheel = display zoom,
           one-finger drag while zoomed = pan. The big play
           overlay is pointer-events:none and stays centred on
           the stage, outside the zoom layer. */
        function edTogglePlay() {
          if (!edFile) return;
          if (edVideo.paused || edVideo.ended) {
            if (edSegs.length &&
                (edVideo.ended || edSourceToEdit(edVideo.currentTime || 0) >= edEditDuration() - 0.02)) {
              // At the end of the edit: restart from the top.
              edSeekSource(edSegs[0].start);
            } else {
              edEnsurePlayheadKept();
            }
            edVideo.play().catch(function () {});
          } else { try { edVideo.pause(); } catch (e) {} }
        }
        edZoom = makeStageZoom({
          stage: $('edStage'),
          layer: $('edZoomLayer'),
          mediaBox: $('edMediaBox'),
          getAspect: function () {
            return (edVideo.videoWidth && edVideo.videoHeight)
              ? edVideo.videoWidth / edVideo.videoHeight : 0;
          },
          onTap: edTogglePlay
        });
        edBigPlay.addEventListener('click', edTogglePlay);
        // Frame / second stepping in EDIT time, so stepping
        // across a junction lands in the next kept segment and
        // never inside a deleted range.
        function edStep(d) {
          if (!edDuration || !edSegs.length) return;
          try { edVideo.pause(); } catch (e) {}
          var et = edSourceToEdit(edVideo.currentTime || 0) + d;
          et = Math.max(0, Math.min(edEditDuration(), et));
          edSeekEdit(et);
          edSyncPlayhead();
        }
        $('edBack1s').addEventListener('click', function () { edStep(-1); });
        $('edFwd1s').addEventListener('click', function () { edStep(1); });
        $('edBackFrame').addEventListener('click', function () { edStep(-1 / 30); });
        $('edFwdFrame').addEventListener('click', function () { edStep(1 / 30); });

        function edSyncTimeline() {
          if (!edDuration) return;
          edSyncPlayhead();
        }
        function edSyncPlayhead() {
          var t = edVideo.currentTime || 0;
          // While scrubbing, the timeline and clock follow the
          // finger (edScrubTargetEt) immediately; the video clock
          // only catches up as throttled seeks land, and keying
          // the transform off it made dragging feel stuck.
          var et = (edScrubbing && edScrubTargetEt != null) ? edScrubTargetEt
            : (edSegs.length ? edSourceToEdit(t) : 0);
          var clockTxt = edFmtT(et);
          if (clockTxt !== edLastClock) { edLastClock = clockTxt; edCurTime.textContent = clockTxt; }
          // Preview follows the segment under the playhead: crossing
          // a boundary swaps filter + playbackRate immediately.
          if (edDuration && edSegs.length) {
            var pIdx = edSegIndexAt(t);
            if (pIdx !== edPreviewSegIdx) edApplyPreview();
          }
          if (edDuration && edPps) {
            // The playhead is fixed at the viewport centre; the
            // content layer scrolls so that x(edit time) sits
            // under it.
            edTlTx = (edTlW || edTlInner.clientWidth) / 2 - edX(et);
            edTlContent.style.transform = 'translate3d(' + edTlTx + 'px,0,0)';
          }
          if (edScrubbing) edScrubTimeEl.textContent = edFmtT(edScrubTargetEt != null ? edScrubTargetEt : et);
        }
        edVideo.addEventListener('timeupdate', edSyncPlayhead);
        edVideo.addEventListener('seeked', edSyncPlayhead);
        edVideo.addEventListener('play', function () {
          edIcoPlay.classList.add('hidden'); edIcoPause.classList.remove('hidden');
          edBigPlay.classList.add('hidden');
        });
        edVideo.addEventListener('pause', function () {
          edIcoPlay.classList.remove('hidden'); edIcoPause.classList.add('hidden');
          if (edFile) edBigPlay.classList.remove('hidden');
        });
        edPlayBtn.addEventListener('click', edTogglePlay);

        /* ---- timeline gestures: scrub in edit time (content
           scrolls under the fixed centre playhead), boundary-
           marker drag, and two-finger pinch zoom.
           touch-action:none on the viewport keeps the page from
           scrolling along. ---- */
        var edDragMode = null, edDragIdx = -1;
        var edDragStartX = 0, edDragStartT = 0, edDragMoved = false;
        var edDragOrig = null; // boundary drag: junction + edge times at drag start
        var edPointers = {}, edPinch = null;
        edTlInner.addEventListener('pointerdown', function (e) {
          if (!edDuration || edExporting) return;
          edPointers[e.pointerId] = { x: e.clientX, y: e.clientY };
          try { edTlInner.setPointerCapture(e.pointerId); } catch (err) {}
          var ids = Object.keys(edPointers);
          if (ids.length === 2) {
            var p0 = edPointers[ids[0]], p1 = edPointers[ids[1]];
            edPinch = { d: Math.hypot(p0.x - p1.x, p0.y - p1.y), pps: edPps };
            edDragMode = 'pinch';
            edScrubbing = false;
            edScrubTimeEl.classList.add('hidden');
            e.preventDefault();
            return;
          }
          var splitHit = e.target && e.target.closest ? e.target.closest('[data-split-idx]') : null;
          edDragStartX = e.clientX;
          edDragMoved = false;
          if (splitHit) {
            edDragMode = 'split';
            edDragIdx = parseInt(splitHit.getAttribute('data-split-idx'), 10);
            edHistPendingSplit = edSnapshot();
            // Roll edit from the drag-start geometry: pointer
            // movement maps to junction movement, so recentring
            // the playhead on the junction cannot feed back into
            // the drag.
            edDragOrig = (edDragIdx >= 0 && edDragIdx + 1 < edSegs.length) ? {
              junction: edSegEditStart(edDragIdx + 1),
              leftEnd: edSegs[edDragIdx].end,
              rightStart: edSegs[edDragIdx + 1].start,
              leftLen: edSegLen(edDragIdx),
              rightLen: edSegLen(edDragIdx + 1)
            } : null;
            try { edVideo.pause(); } catch (err) {}
          } else {
            edDragMode = 'scrub';
            edDragStartT = edSourceToEdit(edVideo.currentTime || 0);
            edScrubTargetEt = edDragStartT;
            edScrubbing = true;
            edScrubTimeEl.classList.remove('hidden');
            edScrubTimeEl.textContent = edFmtT(edDragStartT);
          }
          e.preventDefault();
        });
        edTlInner.addEventListener('pointermove', function (e) {
          if (edPointers[e.pointerId]) edPointers[e.pointerId] = { x: e.clientX, y: e.clientY };
          if (!edDragMode) return;
          if (Math.abs(e.clientX - edDragStartX) > 4) edDragMoved = true;
          if (edDragMode === 'pinch') {
            if (!edPinch) return;
            var ids = Object.keys(edPointers);
            if (ids.length < 2) return;
            var p0 = edPointers[ids[0]], p1 = edPointers[ids[1]];
            var d = Math.hypot(p0.x - p1.x, p0.y - p1.y);
            if (edPinch.d > 0) edSetZoom(edPinch.pps * d / edPinch.d, false);
            return;
          }
          if (edDragMode === 'scrub') {
            // Edit-time scrub: the deleted ranges have no edit
            // time, so their frames can never appear here.
            // Seeks are throttled: on a heavy file every seek is
            // a keyframe decode, and issuing one per pointermove
            // queues decodes faster than they can finish, so the
            // preview freezes. The latest target is kept pending
            // and issued on release.
            var et = edDragStartT + (edDragStartX - e.clientX) / (edPps || 1);
            et = Math.max(0, Math.min(edEditDuration(), et));
            edScrubTargetEt = et;
            var now = performance.now();
            if (!edVideo.seeking && now - edScrubLastSeek >= 80) {
              edScrubLastSeek = now;
              edScrubPendingEt = null;
              edSeekEdit(et);
            } else {
              edScrubPendingEt = et;
            }
            edScrubTimeEl.textContent = edFmtT(et);
            edSyncPlayhead();
            return;
          }
          if (edDragMode === 'split') {
            if (!edDragOrig || edDragIdx < 0 || edDragIdx + 1 >= edSegs.length) return;
            var target = Math.round((edDragOrig.junction +
              (e.clientX - edDragStartX) / (edPps || 1)) * 10) / 10;
            // Roll: both edges move by the same delta (total
            // edit length unchanged), clamped so both neighbours
            // keep a positive length.
            var delta = target - edDragOrig.junction;
            delta = Math.max(0.1 - edDragOrig.leftLen,
                      Math.min(edDragOrig.rightLen - 0.1, delta));
            edSegs[edDragIdx].end = edDragOrig.leftEnd + delta;
            edSegs[edDragIdx + 1].start = edDragOrig.rightStart + delta;
            // Junction frame = head of the right segment.
            edSeekSource(edSegs[edDragIdx + 1].start);
            edRenderSplitUI();
            edSyncPlayhead();
            return;
          }
        });
        function edEndPointer(e) {
          delete edPointers[e.pointerId];
          if (edDragMode === 'pinch') {
            if (!Object.keys(edPointers).length) {
              edDragMode = null;
              edPinch = null;
              edZoomStripRefresh();
            }
            return;
          }
          if (edDragMode === 'split' && edHistPendingSplit) {
            var sp = edHistPendingSplit;
            edHistPendingSplit = null;
            var changed = edDragOrig && edDragIdx >= 0 && edDragIdx < edSegs.length &&
              Math.abs(edSegs[edDragIdx].end - edDragOrig.leftEnd) > 0.0005;
            if (changed) {
              edHistPush(sp);
              edScheduleStripRebuild();
            }
            edDragOrig = null;
            edRenderSplitUI();
            edSyncSegPanel();
            edLayoutTimeline();
            edSyncPlayhead();
          }
          if (edDragMode === 'scrub' && !edDragMoved) {
            // Plain tap: select the segment under the playhead.
            var idx = edSegIndexAt(edVideo.currentTime || 0);
            if (idx !== edSelectedSeg) { edSelectedSeg = idx; edRenderSplitUI(); edSyncSegPanel(); }
          } else if (edDragMode === 'scrub') {
            if (edScrubPendingEt != null) {
              edSeekEdit(edScrubPendingEt);
              edScrubPendingEt = null;
            }
            edApplyPreview();
          }
          edDragMode = null;
          edScrubbing = false;
          edScrubTargetEt = null;
          edScrubTimeEl.classList.add('hidden');
          edSyncPlayhead();
        }
        ['pointerup', 'pointercancel'].forEach(function (ev) {
          edTlInner.addEventListener(ev, edEndPointer);
        });

        /* ---- filmstrip thumbnails (own hidden <video>, so the
           preview element is never seeked or paused by this) ----
           This is a SECOND decoder on the same file, so it must
           never compete with preview playback: generation pauses
           while the preview plays, heavy sources get far fewer
           thumbnails, preload stays 'metadata' (no whole-file
           buffering in the hidden element), every seek has a
           timeout so one stuck decode cannot hang the strip (or
           keep the decoder alive), and clearing the strip kills
           the hidden element immediately. */
        var edStripToken = 0, edStripVideo = null;
        function edClearStrip() {
          edStripToken++;
          if (edStripVideo) {
            try { edStripVideo.removeAttribute('src'); edStripVideo.load(); } catch (e) {}
            edStripVideo = null;
          }
          while (edStrip.firstChild) edStrip.removeChild(edStrip.firstChild);
        }
        // Rescale existing thumbnails to the current zoom without
        // re-decoding anything. Returns false when there is no
        // strip to rescale yet.
        function edRescaleStrip() {
          var n = edStrip.children.length;
          if (!n || !edDuration) return false;
          var w = (edEditDuration() * (edPps || 10)) / n;
          for (var i = 0; i < n; i++) edStrip.children[i].style.width = w + 'px';
          return true;
        }
        function edBuildFilmstrip() {
          edClearStrip();
          var token = edStripToken;
          if (!edURL || !edDuration || !isFinite(edDuration) || !edSegs.length) return;
          var heavy = edProxyURL ? false : edIsHeavy();
          var stripW = edEditDuration() * (edPps || 10);
          var cap = heavy ? 24 : 64;
          var count = Math.max(8, Math.min(cap, Math.round(stripW / 64) || 8));
          var hv = document.createElement('video');
          hv.muted = true;
          hv.playsInline = true;
          hv.preload = 'metadata';
          hv.src = edPreviewSrc();
          edStripVideo = hv;
          var W = heavy ? 72 : 96, H = heavy ? 51 : 68, idx = 0, dead = false;
          var seekTimer = null;
          function cleanup() {
            if (dead) return; dead = true;
            if (seekTimer) { clearTimeout(seekTimer); seekTimer = null; }
            if (edStripVideo === hv) edStripVideo = null;
            try { hv.removeAttribute('src'); hv.load(); } catch (e) {}
          }
          function blank() {
            var c = document.createElement('canvas');
            c.width = W; c.height = H;
            c.style.width = ((edEditDuration() * (edPps || 10)) / count) + 'px';
            edStrip.appendChild(c);
          }
          function step() {
            if (token !== edStripToken) { cleanup(); return; }
            if (idx >= count) { cleanup(); return; }
            // Preview playback wins: wait until it pauses.
            if (!edVideo.paused && !edVideo.ended) {
              setTimeout(step, 600);
              return;
            }
            // Sample by EDIT time through the mapping, so the
            // strip shows only kept frames, packed like the
            // segments above it.
            var m = edEditToSource((idx + 0.5) / count * edEditDuration());
            var t = Math.max(edSegs[m.idx].start,
                      Math.min(m.src, edSegs[m.idx].end - 0.01, edDuration - 0.05));
            if (seekTimer) clearTimeout(seekTimer);
            seekTimer = setTimeout(function () {
              // Stuck seek (decode too heavy for this device):
              // stop generating, fill the rest blank so the strip
              // layout stays intact, and free the decoder for the
              // preview instead of queueing more seeks behind it.
              if (token !== edStripToken) { cleanup(); return; }
              while (idx < count) { blank(); idx++; }
              cleanup();
            }, 6000);
            try { hv.currentTime = Math.max(0, t); }
            catch (e) { cleanup(); }
          }
          hv.addEventListener('loadeddata', step);
          hv.addEventListener('seeked', function () {
            if (token !== edStripToken) { cleanup(); return; }
            if (seekTimer) { clearTimeout(seekTimer); seekTimer = null; }
            var c = document.createElement('canvas');
            c.width = W; c.height = H;
            c.style.width = ((edEditDuration() * (edPps || 10)) / count) + 'px';
            var ctx = c.getContext('2d');
            var vw = hv.videoWidth || 16, vh = hv.videoHeight || 9;
            var sc = Math.max(W / vw, H / vh);
            try { ctx.drawImage(hv, (W - vw * sc) / 2, (H - vh * sc) / 2, vw * sc, vh * sc); } catch (e) {}
            edStrip.appendChild(c);
            idx++;
            step();
          });
          hv.addEventListener('error', cleanup);
        }

        /* ---- tool bar ----
           分割 splits immediately at the playhead (no panel).
           削除 removes the selected segment from the edit
           (wired where edSyncDeleteBtn is defined; Undo restores
           it). 調整 / 速度 open their panels (one at a time, tap
           again to close). */
        function edSelectTool(name) {
          if (edSelectedSeg < 0 && edDuration && edSegs.length) { edSelectedSeg = edSegIndexAt(edVideo.currentTime || 0); edRenderSplitUI(); }
          edSyncSegPanel();
          edTool = (edTool === name) ? 'none' : name;
          edPanelAdjust.classList.toggle('hidden', edTool !== 'adjust');
          edPanelSpeed.classList.toggle('hidden', edTool !== 'speed');
          [[edToolAdjust, 'adjust'], [edToolSpeed, 'speed']].forEach(function (pair) {
            var on = pair[1] === edTool;
            pair[0].classList.toggle('active', on);
            pair[0].setAttribute('aria-pressed', on ? 'true' : 'false');
          });
          edSyncTimeline();
        }
        edToolSplit.addEventListener('click', function () { edDoSplit(); });
        edToolAdjust.addEventListener('click', function () { edSelectTool('adjust'); });
        edToolSpeed.addEventListener('click', function () { edSelectTool('speed'); });
        edLoopBtn.addEventListener('click', function () {
          edLoop = !edLoop;
          edLoopBtn.setAttribute('aria-pressed', edLoop ? 'true' : 'false');
        });

        /* ---- preview playback: kept segments only ----
           A requestAnimationFrame guard watches the playhead
           while playing (timeupdate alone fires ~4x/s, far too
           coarse to keep deleted frames off screen). Just
           before a segment ends across a deleted gap it seeks
           to the next kept segment's head, early enough (lead
           scaled by playbackRate) that no deleted frame is
           presented. Contiguous segments flow through with no
           seek. At the last segment's end playback stops (or
           wraps, when loop is on). */
        var edGuardRaf = 0;
        // True when deleted gaps exist (segments do not cover the
        // whole source contiguously). Only then does playback need
        // the per-frame guard; plain contiguous playback runs with
        // no rAF loop at all.
        function edHasGaps() {
          if (!edSegs.length || !edDuration) return false;
          if (edSegs[0].start > 0.001) return true;
          for (var i = 0; i + 1 < edSegs.length; i++) {
            if (edSegs[i + 1].start > edSegs[i].end + 0.001) return true;
          }
          return edSegs[edSegs.length - 1].end < edDuration - 0.001;
        }
        function edGuardCheck() {
          if (!edDuration || !edSegs.length || edVideo.paused || edVideo.ended) return false;
          var t = edVideo.currentTime || 0;
          var idx = edSegIndexAt(t);
          var g = edSegs[idx];
          var lead = Math.min(0.3, Math.max(0.05, (edVideo.playbackRate || 1) * 0.05));
          if (t < g.start - 0.001) {
            // Started inside a deleted gap: jump to its end.
            edSeekSource(g.start);
          } else if (t >= g.end - lead) {
            var next = edSegs[idx + 1];
            if (next && next.start > g.end + 0.001) {
              edSeekSource(next.start);
              edPreviewSegIdx = -1;
              edApplyPreview();
            } else if (!next) {
              if (edLoop) {
                edSeekSource(edSegs[0].start);
                edPreviewSegIdx = -1;
                edApplyPreview();
              } else if (g.end < edDuration - 0.001) {
                // Deleted tail: stop on the last kept frame
                // instead of playing into the deleted range.
                try { edVideo.pause(); } catch (err) {}
                edSeekSource(Math.max(g.start, g.end - Math.min(0.01, edSegLen(idx) / 2)));
                edSyncPlayhead();
                return false;
              }
              // Last segment reaches the source end: the
              // natural 'ended' stops playback.
            }
            // Contiguous next segment: no seek, playback flows
            // across the boundary (settings swap in
            // edSyncPlayhead).
          }
          return !edVideo.paused && !edVideo.ended;
        }
        // One rAF loop drives both the deleted-gap guard and the
        // playhead/timeline motion while playing. timeupdate
        // alone fires ~4x/s, which made the scrolling timeline
        // step visibly; per-frame sync keeps it smooth. The
        // loop stops itself when playback pauses or ends.
        function edPlayheadLoop() {
          edGuardRaf = 0;
          if (!edDuration || !edSegs.length || edVideo.paused || edVideo.ended) return;
          edGuardCheck();
          if (edVideo.paused || edVideo.ended) return;
          edSyncPlayhead();
          edGuardRaf = requestAnimationFrame(edPlayheadLoop);
        }
        function edStartPlayheadLoop() {
          if (!edDuration || !edSegs.length) return;
          edEnsurePlayheadKept();
          if (!edGuardRaf) edGuardRaf = requestAnimationFrame(edPlayheadLoop);
        }
        edVideo.addEventListener('play', edStartPlayheadLoop);
        edVideo.addEventListener('playing', edStartPlayheadLoop);
        // Backup for throttled rAF (background tab): timeupdate
        // still gets a check in, just at a coarser grain.
        edVideo.addEventListener('timeupdate', function () {
          if (!edVideo.paused) edGuardCheck();
        });
        edVideo.addEventListener('ended', function () {
          if (edLoop && edSegs.length && !edHasGaps()) {
            // Gapless loop: wrap here instead of via the guard.
            edSeekSource(edSegs[0].start);
            edVideo.play().catch(function () {});
            return;
          }
          edIcoPlay.classList.remove('hidden');
          edIcoPause.classList.add('hidden');
          if (edFile) edBigPlay.classList.remove('hidden');
          edSyncPlayhead();
        });
        edVideo.addEventListener('error', function () {
          if (!edVideo.getAttribute('src') || !edFile) return;
          if (!edDuration && !edProxyURL) {
            // Native decode failed (unsupported container/codec):
            // fall back to a generated preview proxy instead of a
            // dead preview.
            edNativeBad = true;
            if (edMetaTimer) { clearTimeout(edMetaTimer); edMetaTimer = 0; }
            edStartProxy('unplayable');
            return;
          }
          edPreviewError.classList.remove('hidden');
        });
        function edInitDuration(d) {
          if (edDuration) return; // already initialised for this file
          edDuration = d;
          edSegs = [edMakeSeg(0, d)];
          edPreviewSegIdx = -1;
          edSelectedSeg = 0;
          edUndoStack = [];
          edRedoStack = [];
          edUpdateHistBtns();
          edFitPps = edTlInner.clientWidth > 0 ? edTlInner.clientWidth / d : 10;
          edPps = edFitPps;
          edRenderSplitUI();
          edSyncSegPanel();
          edSyncTimeline();
          edLayoutTimeline();
          edSyncPlayhead();
          // Preview first: thumbnails start later (much later for
          // heavy sources) and pause while the preview plays.
          edScheduleStripRebuild(edIsHeavy() ? 1500 : 200);
        }
        edVideo.addEventListener('loadedmetadata', function () {
          edPreviewError.classList.add('hidden');
          if (edMetaTimer) { clearTimeout(edMetaTimer); edMetaTimer = 0; }
          if (edZoom) edZoom.refresh(); // contain-fit to the real aspect
          var d = edVideo.duration;
          if (isFinite(d) && d > 0) {
            edInitDuration(d);
            if (edProxySwap) {
              try { edVideo.currentTime = Math.min(edProxySwap.time, Math.max(0, d - 0.05)); } catch (e) {}
            } else if (edIsHeavy()) {
              // Let the first frames play, then lighten the preview.
              setTimeout(function () { edStartProxy('heavy'); }, 600);
            }
            return;
          }
          if (d === Infinity && !edDurFixTried) {
            // Some recordings (e.g. fragmented MP4 / TS remuxes)
            // report duration=Infinity, which used to leave the
            // editor with no timeline at all. Seeking far past
            // the end forces the browser to compute the real
            // duration; durationchange then initialises the
            // editor and we return to the head.
            edDurFixTried = true;
            var url = edURL;
            var onDur = function () {
              if (url !== edURL || edDuration) {
                edVideo.removeEventListener('durationchange', onDur);
                return;
              }
              var dd = edVideo.duration;
              if (isFinite(dd) && dd > 0) {
                edVideo.removeEventListener('durationchange', onDur);
                try { edVideo.currentTime = 0; } catch (e) {}
                edInitDuration(dd);
              }
            };
            edVideo.addEventListener('durationchange', onDur);
            try { edVideo.currentTime = 1e7; } catch (e) {}
          }
        });

        /* ---- file selection (no accept filter — see converter) ---- */
        function edCleanupResult() {
          if (edResultURL) { URL.revokeObjectURL(edResultURL); edResultURL = null; }
          edResultBlob = null;
          edOutVideo.removeAttribute('src');
          try { edOutVideo.load(); } catch (e) {}
        }
        function edSelectFile(file) {
          if (!file || busy) return;
          hideEdError();
          var ext = extOf(file.name);
          if (ED_OK_EXT.indexOf(ext) === -1) {
            var typeMap = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/mp2t': 'ts', 'video/mpeg': 'mpg', 'video/x-matroska': 'mkv', 'video/x-msvideo': 'avi' };
            var inferred = typeMap[(file.type || '').toLowerCase()];
            if (inferred) ext = inferred;
          }
          if (ED_OK_EXT.indexOf(ext) === -1) {
            showEdError('対応していない形式です: ' + file.name + '\n対応形式: .mp4 / .mov / .m4v / .ts / .mpg / .mpeg / .webm など');
            return;
          }
          edCleanupResult();
          if (edURL) { URL.revokeObjectURL(edURL); edURL = null; }
          edResetProxyState();
          if (edZoom) edZoom.reset();
          edFile = file;
          edExt = ext;
          edDuration = 0;
          edDurFixTried = false;
          edSegs = [];
          edPreviewSegIdx = -1;
          edSelectedSeg = -1;
          edRenderSplitUI();
          edOutName = file.name.replace(/\.[^.]+$/, '') + '_edit.mp4';
          edURL = URL.createObjectURL(file);
          // Buffer ahead so pressing play starts immediately even
          // on a heavy file; the File itself is streamed by the
          // browser, never read into memory here.
          edVideo.preload = 'auto';
          edVideo.src = edURL;
          // If metadata never arrives the browser cannot decode
          // this file natively (or is stuck on a huge/non-faststart
          // file): switch to the preview-proxy path.
          edMetaTimer = setTimeout(function () {
            edMetaTimer = 0;
            if (edFile === file && !edDuration && !edProxyURL) {
              edNativeBad = true;
              edStartProxy('unplayable');
            }
          }, 10000);
          edPreviewError.classList.add('hidden');
          edClearStrip();
          edCurTime.textContent = '0:00.0';
          edTotTime.textContent = '0:00.0';
          edBright.value = '0';
          edContrast.value = '0'; edSat.value = '0'; edTemp.value = '0'; edSharp.value = '0'; edExposure.value = '0'; edClarity.value = '0'; edHdr.value = '0';
          edPreset1Bright.value = '1';
          edFallbackSetting.preset1 = false; edFallbackSetting.preset1Bright = 1;
          edSpeedRange.value = '0';
          edApplyBrightness();
          edApplySpeed();
          edUndoStack = [];
          edRedoStack = [];
          edUpdateHistBtns();
          edPps = 0;
          edFitPps = 0;
          edResultPanel.classList.add('hidden');
          edProgressPanel.classList.add('hidden');
          edDrop.classList.add('hidden');
          edPanel.classList.remove('hidden');
          // No FFmpeg engine preload here: downloading/compiling
          // the ~30MB WASM core competes for CPU and memory with
          // preview playback of a heavy file. Export loads the
          // engine on demand (loadFFmpeg in the export path).
          edPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        edDrop.addEventListener('click', function (e) {
          if (e.target === edDrop || e.target.classList.contains('big') || e.target.classList.contains('small')) edFileInput.click();
        });
        edFileInput.addEventListener('change', function () {
          if (edFileInput.files && edFileInput.files[0]) edSelectFile(edFileInput.files[0]);
          edFileInput.value = '';
        });
        ['dragenter', 'dragover'].forEach(function (ev) {
          edDrop.addEventListener(ev, function (e) { e.preventDefault(); edDrop.classList.add('dragging'); });
        });
        ['dragleave', 'drop'].forEach(function (ev) {
          edDrop.addEventListener(ev, function (e) { e.preventDefault(); edDrop.classList.remove('dragging'); });
        });
        edDrop.addEventListener('drop', function (e) {
          var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
          if (f) edSelectFile(f);
        });

        /* ---- large-file staging: WORKERFS mount of the editor file ---- */
        function edMountInput() {
          var fsType = (window.FFmpegWASM && window.FFmpegWASM.FFFSType && window.FFmpegWASM.FFFSType.WORKERFS) || 'WORKERFS';
          return ffmpeg.createDir('/edmnt').catch(function () {}).then(function () {
            return ffmpeg.mount(fsType, { files: [edFile] }, '/edmnt');
          }).then(function (res) {
            if (res === false) throw new Error('WORKERFS mount refused');
            return '/edmnt/' + edFile.name;
          });
        }
        function edUnmountInput() {
          if (!ffmpeg) return Promise.resolve();
          return ffmpeg.unmount('/edmnt').catch(function () {}).then(function () {
            return ffmpeg.deleteDir('/edmnt').catch(function () {});
          });
        }

        // Editor progress on the SHARED engine instance (registered
        // once per instance; the converter's own handler only ever
        // touches its hidden panel while the editor runs).
        function edEnsureProgressHook() {
          if (ffmpeg && edProgressFor !== ffmpeg && typeof ffmpeg.on === 'function') {
            edProgressFor = ffmpeg;
            ffmpeg.on('progress', function (e) {
              if (!edExporting || edCancelled) return;
              var p = e.progress;
              if (!isFinite(p)) return;
              p = Math.max(0, Math.min(1, p));
              edBarFill.style.width = (p * 100).toFixed(1) + '%';
              edStatusText.textContent = '書き出し中… ' + Math.round(p * 100) + '%';
              if (e.time && edOutDuration) {
                edStatusSub.textContent = fmtDuration(e.time / 1000000) + ' / ' + fmtDuration(edOutDuration) + ' 処理済み';
              }
            });
          }
        }

        /* ============================================================
           Export settings sheet. The 書き出し button opens the
           sheet; export starts only from 書き出し開始. Settings
           live in edSettings for the whole session (kept between
           sheet opens). Filter order in the encode path is
           per-segment: trim/atrim -> that segment's adjustment
           (lutrgb brightness+contrast LUT, eq saturation) /
           colortemperature / unsharp -> scale -> setpts
           (its speed) / atempo (its speed), then concat, then
           the export-wide fps once (behind settb=AVTB). Audio is
           re-encoded at the chosen bitrate or dropped (-an via
           omitting the audio map). The stream-copy fast path is
           used ONLY when nothing at all would change: no
           deletions, EVERY segment at adjust defaults and speed
           1, and every export setting at its default (resolution
           / fps / audio original, quality at the default CRF,
           which a copy ignores anyway).
           ============================================================ */
        var edSettings = { res: 'orig', fps: 0, crf: 18, audio: 'orig' };
        var edSheetBackdrop = $('edSheetBackdrop'), edSheetNote = $('edSheetNote');
        function edSettingsIsDefault() {
          return edSettings.res === 'orig' && edSettings.fps === 0 && edSettings.audio === 'orig' && edSettings.crf === 18;
        }
        // Kept entries per segment (never merged, so per-segment
        // settings keep their boundaries for export). edSegs
        // already holds only kept segments, so this is the same
        // list the timeline shows.
        function edKeptEntries() {
          edEnsureSegSettings();
          var out = [];
          for (var i = 0; i < edSegs.length; i++) {
            var g = edSegs[i];
            if (g.end - g.start < 0.05) continue;
            out.push({ idx: i, start: g.start, end: g.end, setting: g.setting });
          }
          return out;
        }
        // Color conversion parameters for the RGB round-trip,
        // derived from the source's probed color metadata so
        // the LUT runs on the same RGB values the preview
        // shows and the output is tagged the way its YUV
        // values were encoded. Without this, swscale converts
        // back with the bt601 matrix and drops the tag, and a
        // player assuming bt709 (the usual untagged-HD rule)
        // shifts hues by up to ~28 levels. Untagged sources
        // follow that same browser rule: bt709 for HD,
        // bt601 below. Primaries/TRC pass through untouched
        // (swscale converts matrix/range only, as the old
        // in-YUV eq path also preserved them).
        function edAdjColor(info) {
          var c = (info && info.video && info.video.color) || {};
          var res = (info && info.video && info.video.res) || '';
          var rm = /(\d+)×(\d+)/.exec(res);
          // The preview element knows the real dimensions even
          // when the probe log did not yield a resolution.
          var vw = (typeof edVideo !== 'undefined' && edVideo.videoWidth) || (rm ? +rm[1] : 0);
          var vh = (typeof edVideo !== 'undefined' && edVideo.videoHeight) || (rm ? +rm[2] : 0);
          var hd = (vw || vh) ? (vw >= 1280 || vh >= 720) : true;
          var scaleMatrix, tagMatrix;
          switch (c.matrix) {
            case 'bt709': scaleMatrix = 'bt709'; tagMatrix = 'bt709'; break;
            case 'bt470bg': case 'smpte170m':
              scaleMatrix = 'bt601'; tagMatrix = c.matrix; break;
            case 'bt2020nc': case 'bt2020_ncl':
              scaleMatrix = 'bt2020'; tagMatrix = 'bt2020nc'; break;
            case 'smpte240m': scaleMatrix = 'smpte240m'; tagMatrix = 'smpte240m'; break;
            case 'fcc': scaleMatrix = 'fcc'; tagMatrix = 'fcc'; break;
            default:
              if (hd) { scaleMatrix = 'bt709'; tagMatrix = 'bt709'; }
              else { scaleMatrix = 'bt601'; tagMatrix = 'smpte170m'; }
          }
          var PRIMARIES = ['bt709', 'bt470m', 'bt470bg', 'smpte170m', 'smpte240m',
            'film', 'bt2020', 'smpte428', 'smpte431', 'smpte432'];
          var TRCS = ['bt709', 'bt470m', 'bt470bg', 'smpte170m', 'smpte240m', 'linear',
            'log100', 'log316', 'iec61966-2-4', 'bt1361e', 'iec61966-2-1',
            'bt2020-10', 'bt2020-12', 'smpte2084', 'smpte428', 'arib-std-b67'];
          return {
            range: c.range === 'pc' ? 'pc' : 'tv',
            scaleMatrix: scaleMatrix,
            tagMatrix: tagMatrix,
            primaries: PRIMARIES.indexOf(c.primaries) !== -1 ? c.primaries
              : (tagMatrix === 'bt709' && !c.matrix ? 'bt709' : ''),
            trc: TRCS.indexOf(c.trc) !== -1 ? c.trc
              : (tagMatrix === 'bt709' && !c.matrix ? 'bt709' : '')
          };
        }
        // Adjustment filters for one segment, in preview order:
        // brightness+contrast first (the shared LUT, via lutrgb
        // in RGB so it matches the CSS preview per channel),
        // then saturation. The lutrgb expression is the LUT
        // formula itself — normalized domain, pivot 0.5, no
        // intermediate clamp — so FFmpeg builds the identical
        // 256-entry table brightContrastLUT() builds; the +0.5
        // before clip() turns lutrgb's truncation into the
        // same rounding. Converting back to yuv420p right
        // after keeps saturation / colortemperature / unsharp
        // operating in YUV exactly as they did before v0.0.8.
        // Saturation alone (no brightness/contrast) skips the
        // RGB round-trip entirely. The scale flags matter: the
        // bundled core's default swscale YUV->RGB conversion
        // lands ~2 levels low (a displayed 128 becomes 126,
        // which the LUT then amplifies), while
        // accurate_rnd+full_chroma_int converts exactly
        // (verified against the pinned Wasm core).
        function edAdjUsesLUT(s) {
          if (s.preset1) return true;
          var f = adjLUTParams(s.bright, s.contrast, s.exposure, s.hdr);
          return f.gain !== 1 || f.contrast !== 1 || f.hdrK !== 0;
        }
        // Output color tag for a segment that went through the
        // RGB round-trip. This must run AFTER colortemperature
        // (which drops color metadata) — the export loop
        // appends it at the end of the segment chain.
        function edColorTagFilter(color) {
          var col = color || edAdjColor(null);
          var tag = 'setparams=range=tv:colorspace=' + col.tagMatrix;
          if (col.primaries) tag += ':color_primaries=' + col.primaries;
          if (col.trc) tag += ':color_trc=' + col.trc;
          return tag;
        }
        function edAdjFiltersFor(s, color) {
          var parts = [];
          if (edAdjUsesLUT(s)) {
            var col = color || edAdjColor(null);
            var f = adjLUTParams(s.bright, s.contrast, s.exposure, s.hdr);
            // The LUT formula itself (see brightContrastLUT):
            // gain -> contrast -> optional HDR tone curve.
            // プリセット1 folds into this same lutrgb: its
            // combined table replaces `val`, so the preset runs
            // first and the gain/contrast formula then applies
            // to the preset's output — one RGB round-trip total,
            // and with the sliders at 0 the table is exactly
            // clamp(round(LUT[val] * preset1Bright)).
            var valExpr = s.preset1 ? '(' + preset1Expr(s.preset1Bright) + ')' : 'val';
            var base = 'clip(((' + valExpr + '/255*' + f.gain.toFixed(3) +
              '-0.5)*' + f.contrast.toFixed(3) + '+0.5),0,1)';
            var expr = f.hdrK !== 0
              ? 'clip((' + base + (f.hdrK < 0 ? '-' : '+') + Math.abs(f.hdrK).toFixed(3) + '*0.6*sin(PI*' + base + ')*(0.5-' + base + '))*255+0.5,0,255)'
              : 'clip((' + base + ')*255+0.5,0,255)';
            parts.push('scale=in_range=' + col.range + ':out_range=pc' +
              ':in_color_matrix=' + col.scaleMatrix +
              ':out_color_matrix=' + col.scaleMatrix +
              ':flags=accurate_rnd+full_chroma_int');
            parts.push('format=rgb24');
            parts.push("lutrgb=r='" + expr + "':g='" + expr + "':b='" + expr + "'");
            parts.push('scale=in_range=pc:out_range=tv' +
              ':in_color_matrix=' + col.scaleMatrix +
              ':out_color_matrix=' + col.scaleMatrix +
              ':flags=accurate_rnd+full_chroma_int');
            parts.push('format=yuv420p');
          }
          var satF = adjSatFactor(s.sat, s.hdr);
          if (Math.abs(satF - 1) > 0.0005) parts.push('eq=saturation=' + satF.toFixed(3));
          return parts;
        }
        function edTempStrFor(s) { return s.temp !== 0 ? 'colortemperature=temperature=' + Math.round(6500 - s.temp * 27) + ':mix=1:pl=1' : null; }
        function edSharpStrFor(s) { return s.sharp !== 0 ? 'unsharp=5:5:' + adjSharpAmount(s.sharp).toFixed(3) + ':5:5:0' : null; }
        // Clarity (+ HDR local contrast): large-radius unsharp.
        // FFmpeg's unsharp has no midtone weighting, so this is
        // the video-side counterpart of the image routine's
        // midtone-weighted local contrast.
        function edClarityStrFor(s) {
          var amt = adjClarityAmount(s.clarity, s.hdr);
          // 13x13 is the largest square unsharp kernel
          // FFmpeg accepts ((lx/2+ly/2)*2 <= 25).
          return Math.abs(amt) > 0.001 ? 'unsharp=13:13:' + amt.toFixed(3) + ':13:13:0' : null;
        }
        function edCanCopyFast() {
          if (!edFile || !edDuration || !edSettingsIsDefault()) return false;
          if (!edAllSegsDefault()) return false;
          var segs = edKeptSegments();
          return segs.length === 1 && segs[0][0] <= 0.001 && segs[0][1] >= edDuration - 0.001;
        }
        function edSyncSheetChips() {
          [['edResChips', 'res', String(edSettings.res)], ['edFpsChips', 'fps', String(edSettings.fps)], ['edCrfChips', 'crf', String(edSettings.crf)], ['edAudioChips', 'audio', String(edSettings.audio)]].forEach(function (cfg) {
            var box = $(cfg[0]);
            if (!box) return;
            var btns = box.querySelectorAll('[data-' + cfg[1] + ']');
            for (var i = 0; i < btns.length; i++) {
              btns[i].classList.toggle('active', btns[i].getAttribute('data-' + cfg[1]) === cfg[2]);
            }
          });
          var fast = edCanCopyFast();
          edSheetNote.textContent = fast ? 'コピーで高速書き出し（無劣化）' : '再エンコードします';
          edSheetNote.classList.toggle('fast', fast);
        }
        function edBindChips(containerId, attr, key, isNum) {
          $(containerId).addEventListener('click', function (e) {
            var b = e.target && e.target.closest ? e.target.closest('[data-' + attr + ']') : null;
            if (!b) return;
            var v = b.getAttribute('data-' + attr);
            edSettings[key] = isNum ? parseInt(v, 10) : v;
            edSyncSheetChips();
          });
        }
        edBindChips('edResChips', 'res', 'res', false);
        edBindChips('edFpsChips', 'fps', 'fps', true);
        edBindChips('edCrfChips', 'crf', 'crf', true);
        edBindChips('edAudioChips', 'audio', 'audio', false);
        function edOpenSheet() {
          if (!edFile || busy) return;
          hideEdError();
          edSyncSheetChips();
          edSheetBackdrop.classList.remove('hidden');
        }
        function edCloseSheet() { edSheetBackdrop.classList.add('hidden'); }
        $('edSheetClose').addEventListener('click', edCloseSheet);
        edSheetBackdrop.addEventListener('click', function (e) { if (e.target === edSheetBackdrop) edCloseSheet(); });
        $('edSheetStart').addEventListener('click', function () { edCloseSheet(); edExport(); });

        function edEncVideoArgs() {
          return ['-c:v', 'libx264', '-preset', 'superfast', '-crf', String(edSettings.crf), '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1'];
        }
        // Scale filter for the chosen resolution, or null. Never
        // upscales: a target at/above the source's short side is
        // dropped. Portrait video is scaled on its short side
        // (width), landscape on its height — aspect always kept,
        // dimensions kept even.
        function edScaleFilter(info) {
          if (edSettings.res === 'orig') return null;
          var H = parseInt(edSettings.res, 10);
          var res = info && info.video ? info.video.res : '';
          var m = /(\d+)×(\d+)/.exec(res || '');
          if (m) {
            var w = +m[1], h = +m[2];
            if (Math.min(w, h) <= H) return null;
            var ow, oh;
            if (w >= h) { oh = H; ow = Math.round(w * H / h / 2) * 2; }
            else { ow = H; oh = Math.round(h * H / w / 2) * 2; }
            return 'scale=' + ow + ':' + oh;
          }
          return "scale=w='if(gte(iw,ih),-2,min(iw," + H + "))':h='if(gte(iw,ih),min(ih," + H + "),-2)'";
        }
        // Explicit audio bitrate args, or null for 元のまま
        // (the caller then keeps its copy / AAC-320k behaviour).
        function edAudioEncArgs(hasAudio) {
          if (!hasAudio || edSettings.audio === 'mute' || edSettings.audio === 'orig') return null;
          return ['-c:a', 'aac', '-b:a', edSettings.audio + 'k'];
        }

        var ED_ENC_VIDEO = ['-c:v', 'libx264', '-preset', 'superfast', '-crf', '10', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1'];

        async function edExport() {
          if (!edFile || busy) return;
          hideEdError();
          edCancelProxyGen();
          busy = true; edExporting = true; edCancelled = false;
          var myRun = ++edRunId;
          edExportBtn.disabled = true;
          edUpdateHistBtns();
          edResultPanel.classList.add('hidden');
          edProgressPanel.classList.remove('hidden');
          edProgressTitle.textContent = '書き出し中…';
          edBarFill.style.width = '0%';
          edStatusText.textContent = '準備中…';
          edStatusSub.textContent = '';
          edProgressPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          var inPath = null, stagedName = null, mounted = false, outName = 'ed_output.mp4';
          try {
            await loadFFmpeg(function (t, r) {
              if (myRun !== edRunId) return;
              edStatusText.textContent = t + (r != null && r < 1 ? ' ' + Math.round(r * 100) + '%' : '');
              if (r != null) edBarFill.style.width = (r * 100).toFixed(1) + '%';
            });
            edCheckCancel();
            edEnsureProgressHook();
            edStatusText.textContent = 'ファイルを読み込んでいます…';
            if (edFile.size > LARGE_THRESHOLD) {
              inPath = await edMountInput();
              mounted = true;
            } else {
              stagedName = 'ed_input.' + edExt;
              var data = await smallFileToUint8Array(edFile);
              await ffmpeg.writeFile(stagedName, data);
              data = null;
              inPath = stagedName;
            }
            edCheckCancel();
            edStatusText.textContent = '解析しています…';
            var info = await probeAccessiblePath(inPath);
            if (!info || !info.video) throw new Error('映像ストリームが見つかりませんでした。対応していないファイルの可能性があります。');
            var hasAudio = !!info.audio;
            var D = edDuration > 0 ? edDuration : (info.duration || 0);
            if (!D || !isFinite(D)) throw new Error('動画の長さを取得できませんでした');
            if (edDuration <= 0) {
              // Metadata-less source: the preview never reported a
              // duration, so no segment state can exist — adopt
              // the probed duration as one whole-video segment.
              edDuration = D;
              if (!edSegs.length) edSegs = [edMakeSeg(0, D)];
            }
            // Kept segments: exactly edSegs, the same list the
            // timeline packs and playback guards, so preview and
            // export can never disagree.
            var segs = edKeptSegments();
            if (!segs.length) throw new Error('残る範囲がありません。削除区間を調整してください。');
            var entries = edKeptEntries();
            if (!entries.length) throw new Error('残る範囲がありません。削除区間を調整してください。');
            edOutDuration = entries.reduce(function (a, e) { return a + (e.end - e.start) / e.setting.speed; }, 0);
            var anySegModified = entries.some(function (e) { return edSegIsModified(e.setting); });
            var isFullRange = segs.length === 1 && segs[0][0] <= 0.001 && segs[0][1] >= D - 0.001;
            var useFilter = anySegModified || !isFullRange || !edSettingsIsDefault();
            var srcIsTs = TS_EXT.indexOf(edExt) !== -1;
            var code = -1, done = false;

            if (!useFilter) {
              /* Fast path: no deletions and no brightness — the
                 whole video is kept, so this is a plain remux:
                 stream copy first (lossless, fastest). Falls back
                 to a re-encode of the whole video when the copy
                 does not verify. */
              var copyArgs = ['-y', '-i', inPath, '-c', 'copy'];
              if (srcIsTs) {
                copyArgs.push('-avoid_negative_ts', 'make_zero');
                if (hasAudio && info.audio.codec === 'aac') copyArgs.push('-bsf:a', 'aac_adtstoasc');
              }
              copyArgs.push('-movflags', '+faststart', outName);
              code = await ffmpeg.exec(copyArgs);
              edCheckCancel();
              if (code === 0) {
                var vinfo = null;
                try { vinfo = await probeAccessiblePath(outName); } catch (e) { vinfo = null; }
                if (vinfo && vinfo.video) done = true;
              }
              if (!done) {
                await deleteFileSafe(outName);
                edStatusText.textContent = '変換しています…';
                var encArgs = ['-y', '-i', inPath, '-threads', '1'].concat(edEncVideoArgs());
                var vfParts = [];
                var scF = edScaleFilter(info);
                if (scF) vfParts.push(scF);
                if (edSettings.fps) vfParts.push('fps=' + edSettings.fps);
                if (vfParts.length) encArgs.push('-vf', vfParts.join(','));
                var aEnc = edAudioEncArgs(hasAudio);
                if (!hasAudio) {
                  /* no audio in source */
                } else if (edSettings.audio === 'mute') {
                  encArgs.push('-an');
                } else if (aEnc) {
                  encArgs = encArgs.concat(aEnc);
                } else if (AUDIO_COPY_PLAYABLE.indexOf(info.audio.codec) !== -1) {
                  encArgs.push('-c:a', 'copy');
                  if (srcIsTs && info.audio.codec === 'aac') encArgs.push('-bsf:a', 'aac_adtstoasc');
                } else {
                  encArgs.push('-c:a', 'aac', '-b:a', '320k');
                }
                encArgs.push('-movflags', '+faststart', outName);
                code = await ffmpeg.exec(encArgs);
                edCheckCancel();
                if (code !== 0) throw new Error('FFmpeg がエラーで終了しました(コード ' + code + ')。メモリ不足の可能性があります。');
              }
            } else {
              /* Filter path (per-segment): for each kept
                 segment: trim -> its adjustment (lutrgb
                 brightness+contrast LUT, eq saturation) /
                 colortemperature / unsharp -> scale (export-wide)
                 -> setpts by ITS speed; audio: atrim -> its
                 atempo chain. Then concat all segments, and apply
                 the export-wide frame rate ONCE to the
                 concatenated video (settb=AVTB first, so fps sees
                 a uniform timebase regardless of the source /
                 per-segment setpts). No global adjustment /
                 setpts / atempo. Audio mute drops the
                 audio side entirely.
                 Statements are joined with ';' and must NEVER
                 end with one: the bundled FFmpeg core (5.1)
                 parses a trailing ';' as an empty filter chain
                 ("No such filter: ''") and aborts the whole
                 graph with exit code 1 — that was the fps-export
                 failure (any filter-path export hit it; the
                 all-default copy path never builds a graph). */
              hasAudio = hasAudio && edSettings.audio !== 'mute';
              var scF2 = edScaleFilter(info);
              var adjColor = edAdjColor(info);
              var fcParts = [];
              entries.forEach(function (e, i) {
                var vChain = edAdjFiltersFor(e.setting, adjColor);
                var tpS = edTempStrFor(e.setting); if (tpS) vChain.push(tpS);
                var clS = edClarityStrFor(e.setting); if (clS) vChain.push(clS);
                var shS = edSharpStrFor(e.setting); if (shS) vChain.push(shS);
                if (scF2) vChain.push(scF2);
                // After colortemperature (it drops color
                // metadata): re-tag segments that went through
                // the RGB round-trip with the source's color
                // description, matching how their YUV was
                // encoded in edAdjFiltersFor.
                if (edAdjUsesLUT(e.setting)) vChain.push(edColorTagFilter(adjColor));
                if (e.setting.speed !== 1) vChain.push('setpts=PTS/' + e.setting.speed.toFixed(5));
                fcParts.push('[0:v]trim=start=' + f3(e.start) + ':end=' + f3(e.end) + ',setpts=PTS-STARTPTS' + (vChain.length ? ',' + vChain.join(',') : '') + '[v' + i + ']');
                if (hasAudio) {
                  var atempos = edAtempoChain(e.setting.speed);
                  fcParts.push('[0:a]atrim=start=' + f3(e.start) + ':end=' + f3(e.end) + ',asetpts=PTS-STARTPTS' + (atempos.length ? ',' + atempos.join(',') : '') + '[a' + i + ']');
                }
              });
              var vin = '', ain = '';
              entries.forEach(function (e, i) { vin += '[v' + i + ']'; if (hasAudio) ain += '[a' + i + ']'; });
              var vPost = edSettings.fps ? 'settb=AVTB,fps=' + edSettings.fps : 'null';
              if (entries.length > 1) {
                fcParts.push(vin + 'concat=n=' + entries.length + ':v=1:a=0[vcat]');
                fcParts.push('[vcat]' + vPost + '[vout]');
                if (hasAudio) fcParts.push(ain + 'concat=n=' + entries.length + ':v=0:a=1[aout]');
              } else {
                fcParts.push('[v0]' + vPost + '[vout]');
                if (hasAudio) fcParts.push('[a0]anull[aout]');
              }
              var fc = fcParts.join(';');
              var aLabel = '[aout]';
              var fcArgs = ['-y', '-i', inPath, '-filter_complex', fc, '-map', '[vout]'];
              if (hasAudio) fcArgs.push('-map', aLabel);
              fcArgs = fcArgs.concat(edEncVideoArgs());
              if (hasAudio) {
                var aEnc2 = edAudioEncArgs(hasAudio);
                if (aEnc2) fcArgs = fcArgs.concat(aEnc2);
                else fcArgs.push('-c:a', 'aac', '-b:a', '320k');
              }
              fcArgs.push('-threads', '1', '-movflags', '+faststart', outName);
              edStatusText.textContent = '変換しています…';
              code = await ffmpeg.exec(fcArgs);
              edCheckCancel();
              if (code !== 0) throw new Error('FFmpeg がエラーで終了しました(コード ' + code + ')。メモリ不足の可能性があります。');
            }

            edStatusText.textContent = '出力ファイルを検証しています…';
            var vinfo2 = await probeAccessiblePath(outName);
            if (!vinfo2 || !vinfo2.video) throw new Error('検証に失敗したため「成功」にはしませんでした: 出力ファイルに映像ストリームが見つかりませんでした。');
            var raw = await ffmpeg.readFile(outName);
            var srcBytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
            var plainCopy = new Uint8Array(srcBytes.length);
            plainCopy.set(srcBytes);
            var newBlob = new Blob([plainCopy], { type: 'video/mp4' });
            if (newBlob.size === 0) throw new Error('出力ファイルが空でした。検証に失敗したため「成功」にはしませんでした。');
            await deleteFileSafe(outName);
            if (mounted) { await edUnmountInput(); mounted = false; }
            if (stagedName) { await deleteFileSafe(stagedName); stagedName = null; }
            edCleanupResult();
            edResultBlob = newBlob;
            edResultURL = URL.createObjectURL(edResultBlob);
            if (edResultBlob.size <= PREVIEW_AUTOLOAD_LIMIT) edOutVideo.src = edResultURL;
            edDownloadBtn.href = edResultURL;
            edDownloadBtn.setAttribute('download', edOutName);
            $('edOutName').textContent = edOutName;
            $('edOutSize').textContent = fmtSize(edResultBlob.size);
            edShareBtn.classList.toggle('hidden', edResultBlob.size > SHARE_LIMIT);
            edDownloadBtn.classList.toggle('btn-primary', edResultBlob.size > SHARE_LIMIT);
            edBarFill.style.width = '100%';
            edProgressPanel.classList.add('hidden');
            edResultPanel.classList.remove('hidden');
            edResultPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          } catch (err) {
            if (mounted) { try { await edUnmountInput(); } catch (e) {} }
            if (stagedName) { try { await deleteFileSafe(stagedName); } catch (e) {} }
            try { await deleteFileSafe(outName); } catch (e) {}
            if (!edCancelled && myRun === edRunId && !(err && err.message === '__cancelled__')) {
              edProgressPanel.classList.add('hidden');
              showEdError('書き出しに失敗しました。\n' + (err && err.message ? err.message : err));
            }
          }
          if (myRun === edRunId) {
            busy = false; edExporting = false;
            edExportBtn.disabled = false;
            edUpdateHistBtns();
          }
        }
        edExportBtn.addEventListener('click', edOpenSheet);

        edCancelBtn.addEventListener('click', function () {
          if (!edExporting) return;
          edCancelled = true;
          edRunId++;
          loadSeq++;
          engineLoadPromise = null;
          engineProgressListeners = [];
          try { if (ffmpeg) ffmpeg.terminate(); } catch (e) {}
          ffmpeg = null;
          loaded = false;
          busy = false; edExporting = false;
          edExportBtn.disabled = false;
          edProgressPanel.classList.add('hidden');
          showEdError('キャンセルしました');
        });

        edShareBtn.addEventListener('click', function () {
          shareBlobFile(edResultBlob, edOutName, edDownloadBtn);
        });

        /* ---- full reset back to the drop screen (top-right
           リセット button, behind an in-page confirmation, and
           the result panel's 別の動画を編集 button) ---- */
        function edResetToDrop() {
          try { edVideo.pause(); } catch (e) {}
          if (edZoom) edZoom.reset();
          edCleanupResult();
          if (edURL) { URL.revokeObjectURL(edURL); edURL = null; }
          edResetProxyState();
          edFile = null;
          edDuration = 0;
          edDurFixTried = false;
          clearTimeout(edStripTimer);
          edSegs = [];
          edPreviewSegIdx = -1;
          edSelectedSeg = -1;
          edUndoStack = [];
          edRedoStack = [];
          edUpdateHistBtns();
          edRenderSplitUI();
          edVideo.removeAttribute('src');
          try { edVideo.load(); } catch (e) {}
          edVideo.style.filter = '';
          edClearStrip();
          edBright.value = '0';
          edContrast.value = '0'; edSat.value = '0'; edTemp.value = '0'; edSharp.value = '0'; edExposure.value = '0'; edClarity.value = '0'; edHdr.value = '0';
          edPreset1Bright.value = '1';
          edFallbackSetting.preset1 = false; edFallbackSetting.preset1Bright = 1;
          edSpeedRange.value = '0';
          edApplyBrightness();
          edApplySpeed();
          edResultPanel.classList.add('hidden');
          edProgressPanel.classList.add('hidden');
          edPanel.classList.add('hidden');
          edDrop.classList.remove('hidden');
          hideEdError();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        edAgainBtn.addEventListener('click', edResetToDrop);
        var edConfirmBackdrop = $('edConfirmBackdrop');
        $('edFileResetBtn').addEventListener('click', function () {
          if (!edFile || edExporting) return;
          edConfirmBackdrop.classList.remove('hidden');
        });
        $('edConfirmCancel').addEventListener('click', function () { edConfirmBackdrop.classList.add('hidden'); });
        edConfirmBackdrop.addEventListener('click', function (e) { if (e.target === edConfirmBackdrop) edConfirmBackdrop.classList.add('hidden'); });
        $('edConfirmOk').addEventListener('click', function () {
          edConfirmBackdrop.classList.add('hidden');
          edResetToDrop();
        });

        /* ============================================================
           Image editor tab
           Pure Canvas 2D — no external library, no FFmpeg, nothing
           leaves the browser. The canvas always holds the image at
           its ORIGINAL pixel size; CSS only scales the display.
           Every bake operation first pushes a snapshot onto a
           bounded undo stack. Saving defaults to PNG (lossless,
           so a JPEG source is never re-compressed); a JPEG encode
           with a quality setting is available as an option.
           ============================================================ */

        var imDrop = $('imDrop'), imFileInput = $('imFileInput');
        var imPanel = $('imPanel'), imStage = $('imStage'), imCanvas = $('imCanvas');
        var imCtx = imCanvas.getContext('2d');
        var imZoom = null; // fixed-stage pinch zoom, set up with the stage handlers below
        var imZoomSnap = null; // edit state at first finger down, restored if a pinch takes over
        var imSelBox = $('imSelBox'), imTextDot = $('imTextDot'), imTextPrev = $('imTextPrev');
        var imMeta = $('imMeta'), imErrorBox = $('imErrorBox');
        var imUndoBtn = $('imUndoBtn');
        // Text-tool controls live up here with the other element
        // refs, NOT down in the text section: imRenderTextPrev()
        // reads them, and imSetTool('cut') already calls it during
        // init — when they were declared in the later text section
        // they were still undefined at that point, the TypeError
        // aborted this whole init block (no stage/tool/save handlers
        // were ever attached), and the same throw inside
        // imAfterEdit() stopped done() before it could hide the
        // drop zone and show the panel, so every upload — PNG,
        // JPEG, any format, input or drop — appeared to do nothing.
        var imTextInput = $('imTextInput'), imTextSize = $('imTextSize'), imTextSizeVal = $('imTextSizeVal');
        var imTextBoldBtn = $('imTextBold'), imTextAddBtn = $('imTextAdd');
        // Cut-tool element refs, declared up here for the same
        // reason as the text refs above: imSetTool() runs during
        // init and touches every tool's panel/canvas, so these must
        // exist before that first call.
        var imCutCanvas = $('imCutCanvas'), imCutBox = $('imCutBox');
        var imCutAngle = $('imCutAngle'), imCutAngleVal = $('imCutAngleVal');
        var imCutPerspV = $('imCutPerspV'), imCutPerspVVal = $('imCutPerspVVal');
        var imCutPerspH = $('imCutPerspH'), imCutPerspHVal = $('imCutPerspHVal');
        var imCutInfo = $('imCutInfo'), imCutApplyBtn = $('imCutApply');
        var imCutFlipHBtn = $('imCutFlipH'), imCutFlipVBtn = $('imCutFlipV');
        var imBlurRemoveBtn = $('imBlurRemove');
        // Adjust-tool refs up here too: imSetTool() touches the
        // adjust preview during init.
        var imAdjBright = $('imAdjBright'), imAdjContrast = $('imAdjContrast'), imAdjSat = $('imAdjSat');
        var imAdjTemp = $('imAdjTemp'), imAdjSharp = $('imAdjSharp');
        var imAdjBrightVal = $('imAdjBrightVal'), imAdjContrastVal = $('imAdjContrastVal'), imAdjSatVal = $('imAdjSatVal');
        var imAdjTempVal = $('imAdjTempVal'), imAdjSharpVal = $('imAdjSharpVal');
        var imAdjExposure = $('imAdjExposure'), imAdjClarity = $('imAdjClarity'), imAdjHdr = $('imAdjHdr');
        var imAdjExposureVal = $('imAdjExposureVal'), imAdjClarityVal = $('imAdjClarityVal'), imAdjHdrVal = $('imAdjHdrVal');
        var imAdjApplyBtn = $('imAdjApply');
        var imPreset1Btn = $('imPreset1'), imPreset1Bright = $('imPreset1Bright'), imPreset1BrightVal = $('imPreset1BrightVal');
        var imPreset1 = false;
        var imAdjCanvas = $('imAdjCanvas');
        // Adjust preview: a downscaled copy of imCanvas (long edge
        // capped) that the SAME pixel routine as the bake runs on,
        // shown in imAdjCanvas in place of imCanvas. Null = stale;
        // rebuilt lazily on the next preview render.
        var imAdjPreviewSrc = null;
        var imAdjRaf = 0;
        var IM_ADJ_PREVIEW_MAX = 1024;

        var imFile = null, imOutName = 'image_edit.png', imBaseName = 'image';
        var imTool = 'cut';             // 'cut' | 'adjust' | 'text' | 'blur' | 'region'
        var imSel = null;               // {x,y,w,h} in canvas pixels, or null
        // Cut tool state. imCutRect is in TRANSFORMED-image pixels
        // (after flip/rot90/tilt/perspective), i.e. the pixel space
        // of imCutCanvas. imCutTransformed caches that transformed
        // image so preview and apply share exactly the same pixels.
        var imCutState = { angle: 0, rot: 0, flipH: false, flipV: false, perspV: 0, perspH: 0, aspect: 'free' };
        var imCutRect = null;           // {x,y,w,h} or null
        var imCutTransformed = null;    // canvas, or null when stale
        var imCutDrag = null;
        var imCutRaf = 0;
        // Whole-image blur ONLY: canvas snapshot taken immediately
        // before a whole-image blur is baked. Kept strictly separate
        // from the region (mosaic panel) blur, which is a normal
        // bake and is never restored by "ぼかしを外す".
        var imBlurSnapshot = null;
        var imUndoStack = [];           // cloned canvases, newest last
        var IM_UNDO_MAX = 10;
        var imDrag = null;              // active pointer drag state
        var imTextPos = null;           // {x,y} baseline point, canvas px
        var imTextColor = '#ffffff';
        var imRegionType = 'mosaic';
        var imSaveBlob = null, imSaveURL = null, imSaveDirty = true;
        var imSaveFormat = 'png';       // 'png' (lossless) | 'jpeg'
        // CanvasRenderingContext2D.filter is missing on older
        // Safari; blur then falls back to a downscale/upscale pass.
        var imFilterOK = (function () {
          try {
            var c = document.createElement('canvas').getContext('2d');
            c.filter = 'blur(2px)';
            return !!c.filter && c.filter !== 'none';
          } catch (e) { return false; }
        })();

        function showImError(msg) { imErrorBox.textContent = msg; imErrorBox.classList.remove('hidden'); }
        function hideImError() { imErrorBox.classList.add('hidden'); imErrorBox.textContent = ''; }
        function imScale() {
          var w = imCanvas.clientWidth;
          return w > 0 ? imCanvas.width / w : 1;
        }
        function imFont(px) {
          return px + 'px "Hiragino Kaku Gothic ProN", "Hiragino Sans", "Noto Sans JP", sans-serif';
        }

        /* ---- undo ---- */
        function imPushUndo() {
          var c = document.createElement('canvas');
          c.width = imCanvas.width; c.height = imCanvas.height;
          c.getContext('2d').drawImage(imCanvas, 0, 0);
          imUndoStack.push(c);
          while (imUndoStack.length > IM_UNDO_MAX) imUndoStack.shift();
          imUndoBtn.disabled = false;
        }
        imUndoBtn.addEventListener('click', function () {
          var c = imUndoStack.pop();
          if (!c) return;
          imCanvas.width = c.width; imCanvas.height = c.height;
          imCtx.drawImage(c, 0, 0);
          imUndoBtn.disabled = imUndoStack.length === 0;
          imSel = null;
          imAfterEdit(false);
          if (imTool === 'adjust') imAdjPreview();
          if (imTool === 'cut' && imFile) imCutRenderPreview(true);
        });

        function imAfterEdit(keepFilterPreview) {
          if (!keepFilterPreview) { imCanvas.style.filter = ''; imAdjPreviewSrc = null; }
          imSaveDirty = true;
          imMeta.textContent = (imFile ? imFile.name + ' · ' : '') + imCanvas.width + ' × ' + imCanvas.height + ' px · ' + (imSaveFormat === 'jpeg' ? 'JPEG' : 'PNG') + 'で保存';
          if (imZoom) imZoom.refresh(); // aspect may have changed (cut / undo)
          imRenderSel();
          imRenderTextPrev();
        }

        /* ---- file loading ---- */
        function imDrawLoaded(source, sw, sh) {
          if (imZoom) imZoom.reset();
          imCanvas.width = sw; imCanvas.height = sh;
          imCtx.drawImage(source, 0, 0, sw, sh);
          imUndoStack = [];
          imUndoBtn.disabled = true;
          imSel = null;
          imCutResetState();
          imBlurSnapshot = null;
          imBlurRemoveBtn.disabled = true;
          imTextPos = { x: Math.round(sw * 0.06), y: Math.round(sh * 0.92) };
          $('imBlurRange').value = '0';
          $('imBlurVal').textContent = '0';
          $('imBlurApply').disabled = true;
          imAdjResetSliders();
          imAfterEdit(false);
          if (imTool === 'cut') imCutRenderPreview(true);
        }
        function imSyncOutName() {
          imOutName = imBaseName + '_edit' + (imSaveFormat === 'jpeg' ? '.jpg' : '.png');
        }
        function imSelectFile(file) {
          if (!file) return;
          hideImError();
          // No format-name gate: a file is accepted whenever the
          // browser can decode it — JPEG included, whatever its
          // extension (.jpg / .jpeg / .jfif …) or MIME type says,
          // and HEIC only where the browser itself can decode it.
          // Undecodable files land in fail() below.
          imFile = file;
          imBaseName = file.name.replace(/\.[^.]+$/, '') || 'image';
          imSyncOutName();
          var url = URL.createObjectURL(file);
          function fail() {
            URL.revokeObjectURL(url);
            imFile = null;
            showImError('画像を読み込めませんでした: ' + file.name + '\n対応形式: PNG / JPEG / WEBP / GIF / BMP など、ブラウザで表示できる画像');
          }
          function done(source, sw, sh) {
            URL.revokeObjectURL(url);
            if (!sw || !sh) { fail(); return; }
            imDrawLoaded(source, sw, sh);
            imDrop.classList.add('hidden');
            imPanel.classList.remove('hidden');
            imPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
          function viaImage() {
            var img = new Image();
            img.onload = function () { done(img, img.naturalWidth, img.naturalHeight); };
            img.onerror = fail;
            img.src = url;
          }
          function viaBitmap(useOpts) {
            var p = null;
            try {
              p = useOpts
                ? createImageBitmap(file, { imageOrientation: 'from-image' })
                : createImageBitmap(file);
            } catch (e) { p = null; }
            if (!p || typeof p.then !== 'function') {
              if (useOpts) viaBitmap(false); else viaImage();
              return;
            }
            p.then(function (bmp) {
              done(bmp, bmp.width, bmp.height);
              if (bmp.close) bmp.close();
            }, function () {
              if (useOpts) viaBitmap(false); else viaImage();
            });
          }
          if (window.createImageBitmap) viaBitmap(true);
          else viaImage();
        }
        imDrop.addEventListener('click', function (e) {
          if (e.target === imDrop || e.target.classList.contains('big') || e.target.classList.contains('small')) imFileInput.click();
        });
        imFileInput.addEventListener('change', function () {
          if (imFileInput.files && imFileInput.files[0]) imSelectFile(imFileInput.files[0]);
          imFileInput.value = '';
        });
        ['dragenter', 'dragover'].forEach(function (ev) {
          imDrop.addEventListener(ev, function (e) { e.preventDefault(); imDrop.classList.add('dragging'); });
        });
        ['dragleave', 'drop'].forEach(function (ev) {
          imDrop.addEventListener(ev, function (e) { e.preventDefault(); imDrop.classList.remove('dragging'); });
        });
        imDrop.addEventListener('drop', function (e) {
          var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
          if (f) imSelectFile(f);
        });

        /* ---- tools ---- */
        var imToolBtns = { cut: $('imToolCut'), adjust: $('imToolAdjust'), text: $('imToolText'), blur: $('imToolBlur'), region: $('imToolRegion') };
        var imToolPanels = { cut: $('imPanelCut'), adjust: $('imPanelAdjust'), text: $('imPanelText'), blur: $('imPanelBlur'), region: $('imPanelRegion') };
        function imSetTool(name) {
          imTool = name;
          Object.keys(imToolBtns).forEach(function (k) {
            var on = k === name;
            imToolBtns[k].classList.toggle('active', on);
            imToolBtns[k].setAttribute('aria-pressed', on ? 'true' : 'false');
            imToolPanels[k].classList.toggle('hidden', !on);
          });
          var isCut = name === 'cut';
          imCutCanvas.classList.toggle('hidden', !isCut);
          if (isCut) {
            // The cut tool shows its own canvas; the adjust
            // preview canvas and the main canvas stay hidden.
            imAdjCanvas.classList.add('hidden');
            imCanvas.classList.add('hidden');
            if (imFile) imCutRenderPreview(true);
            else imCutRenderBox();
          } else {
            imCutRenderBox();
            // Unapplied adjust preview lives only in the adjust
            // tool: imAdjPreview() shows/hides imAdjCanvas vs
            // imCanvas; every other tool shows the main canvas.
            if (name === 'adjust') imAdjPreview();
            else {
              imAdjCanvas.classList.add('hidden');
              imCanvas.classList.remove('hidden');
            }
          }
          if (imZoom) imZoom.refresh(); // cut canvas aspect may differ
          imRenderSel();
          imRenderTextPrev();
        }
        Object.keys(imToolBtns).forEach(function (k) {
          imToolBtns[k].addEventListener('click', function () { imSetTool(k); });
        });
        imSetTool('cut');

        /* ---- selection overlay ---- */
        function imRenderSel() {
          var show = imSel && imTool === 'region';
          imSelBox.classList.toggle('hidden', !show);
          if (show) {
            var W = imCanvas.width, H = imCanvas.height;
            imSelBox.style.left = (imSel.x / W * 100) + '%';
            imSelBox.style.top = (imSel.y / H * 100) + '%';
            imSelBox.style.width = (imSel.w / W * 100) + '%';
            imSelBox.style.height = (imSel.h / H * 100) + '%';
          }
          $('imRegionApply').disabled = !imSel;
        }
        function imClampSel() {
          if (!imSel) return;
          var W = imCanvas.width, H = imCanvas.height;
          imSel.x = Math.min(Math.max(imSel.x, 0), W);
          imSel.y = Math.min(Math.max(imSel.y, 0), H);
          imSel.w = Math.min(Math.max(imSel.w, 0), W - imSel.x);
          imSel.h = Math.min(Math.max(imSel.h, 0), H - imSel.y);
        }

        /* ---- pointer interaction on the stage ---- */
        function imEventPos(e) {
          var r = imCanvas.getBoundingClientRect();
          var sx = imCanvas.width / r.width, sy = imCanvas.height / r.height;
          return {
            x: Math.min(Math.max((e.clientX - r.left) * sx, 0), imCanvas.width),
            y: Math.min(Math.max((e.clientY - r.top) * sy, 0), imCanvas.height)
          };
        }
        function imCutEventPos(e) {
          var r = imCutCanvas.getBoundingClientRect();
          if (!r.width || !r.height) return { x: 0, y: 0 };
          var sx = imCutCanvas.width / r.width, sy = imCutCanvas.height / r.height;
          return {
            x: Math.min(Math.max((e.clientX - r.left) * sx, 0), imCutCanvas.width),
            y: Math.min(Math.max((e.clientY - r.top) * sy, 0), imCutCanvas.height)
          };
        }
        imStage.addEventListener('pointerdown', function (e) {
          if (!imFile) return;
          if (imTool === 'cut') {
            if (!imCutRect) return;
            var pc = imCutEventPos(e);
            var tc = e.target;
            var inHandle = tc && tc.classList && tc.classList.contains('im-handle') && tc.parentNode === imCutBox;
            var inBox = tc === imCutBox || (tc && tc.parentNode === imCutBox) || tc === imCutCanvas;
            if (inHandle) {
              imCutDrag = { kind: 'resize', dir: tc.getAttribute('data-dir'), start: { x: imCutRect.x, y: imCutRect.y, w: imCutRect.w, h: imCutRect.h }, pt: pc };
            } else if (tc === imCutBox || (tc && (tc.classList.contains('im-cut-grid-v') || tc.classList.contains('im-cut-grid-h')))) {
              imCutDrag = { kind: 'move', start: { x: imCutRect.x, y: imCutRect.y, w: imCutRect.w, h: imCutRect.h }, pt: pc };
            } else if (pc.x >= imCutRect.x && pc.x <= imCutRect.x + imCutRect.w && pc.y >= imCutRect.y && pc.y <= imCutRect.y + imCutRect.h) {
              imCutDrag = { kind: 'move', start: { x: imCutRect.x, y: imCutRect.y, w: imCutRect.w, h: imCutRect.h }, pt: pc };
            } else {
              return;
            }
            try { imStage.setPointerCapture(e.pointerId); } catch (err) {}
            e.preventDefault();
            imCutRenderBox();
            return;
          }
          var p = imEventPos(e);
          if (imTool === 'text') {
            imTextPos = { x: p.x, y: p.y };
            imDrag = { kind: 'text' };
          } else if (imTool === 'region') {
            var t = e.target;
            if (t && t.classList && t.classList.contains('im-handle') && imSel) {
              imDrag = { kind: 'resize', dir: t.getAttribute('data-dir'), start: { x: imSel.x, y: imSel.y, w: imSel.w, h: imSel.h }, pt: p };
            } else if (t === imSelBox && imSel) {
              imDrag = { kind: 'move', start: { x: imSel.x, y: imSel.y, w: imSel.w, h: imSel.h }, pt: p };
            } else {
              imSel = { x: p.x, y: p.y, w: 0, h: 0 };
              imDrag = { kind: 'new', pt: p };
            }
          } else {
            return; // blur / adjust tools: no stage interaction
          }
          try { imStage.setPointerCapture(e.pointerId); } catch (err) {}
          e.preventDefault();
          imRenderSel();
          imRenderTextPrev();
        });
        imStage.addEventListener('pointermove', function (e) {
          if (imTool === 'cut') {
            if (!imCutDrag || !imCutRect) return;
            var pc2 = imCutEventPos(e);
            var TW = imCutCanvas.width, TH = imCutCanvas.height;
            if (imCutDrag.kind === 'move') {
              var sm = imCutDrag.start;
              imCutRect = {
                x: Math.min(Math.max(sm.x + (pc2.x - imCutDrag.pt.x), 0), TW - sm.w),
                y: Math.min(Math.max(sm.y + (pc2.y - imCutDrag.pt.y), 0), TH - sm.h),
                w: sm.w, h: sm.h
              };
            } else if (imCutDrag.kind === 'resize') {
              var sr = imCutDrag.start, dr = imCutDrag.dir;
              var rx1 = sr.x, ry1 = sr.y, rx2 = sr.x + sr.w, ry2 = sr.y + sr.h;
              // Delta-based: the edge moves by exactly the drag
              // distance, so grabbing a handle off-centre (or at
              // any zoom) does not make the frame jump.
              var cdx = pc2.x - imCutDrag.pt.x, cdy = pc2.y - imCutDrag.pt.y;
              if (dr.indexOf('w') !== -1) rx1 = Math.min(sr.x + cdx, rx2 - 8);
              if (dr.indexOf('e') !== -1) rx2 = Math.max(sr.x + sr.w + cdx, rx1 + 8);
              if (dr.indexOf('n') !== -1) ry1 = Math.min(sr.y + cdy, ry2 - 8);
              if (dr.indexOf('s') !== -1) ry2 = Math.max(sr.y + sr.h + cdy, ry1 + 8);
              rx1 = Math.max(0, rx1); ry1 = Math.max(0, ry1);
              rx2 = Math.min(TW, rx2); ry2 = Math.min(TH, ry2);
              imCutRect = { x: rx1, y: ry1, w: rx2 - rx1, h: ry2 - ry1 };
              imCutFixAspect(dr, sr);
            }
            imCutRenderBox();
            return;
          }
          if (!imDrag) return;
          var p = imEventPos(e);
          if (imDrag.kind === 'text') {
            imTextPos = { x: p.x, y: p.y };
          } else if (imDrag.kind === 'new') {
            var a = imDrag.pt;
            imSel = {
              x: Math.min(a.x, p.x), y: Math.min(a.y, p.y),
              w: Math.abs(p.x - a.x), h: Math.abs(p.y - a.y)
            };
          } else if (imDrag.kind === 'move') {
            var s0 = imDrag.start;
            imSel = {
              x: Math.min(Math.max(s0.x + (p.x - imDrag.pt.x), 0), imCanvas.width - s0.w),
              y: Math.min(Math.max(s0.y + (p.y - imDrag.pt.y), 0), imCanvas.height - s0.h),
              w: s0.w, h: s0.h
            };
          } else if (imDrag.kind === 'resize') {
            var s1 = imDrag.start, d = imDrag.dir;
            var x1 = s1.x, y1 = s1.y, x2 = s1.x + s1.w, y2 = s1.y + s1.h;
            // Delta-based, same as the cut frame: no jump when
            // the handle is grabbed off-centre or while zoomed.
            var rdx = p.x - imDrag.pt.x, rdy = p.y - imDrag.pt.y;
            if (d.indexOf('w') !== -1) x1 = Math.min(s1.x + rdx, x2 - 4);
            if (d.indexOf('e') !== -1) x2 = Math.max(s1.x + s1.w + rdx, x1 + 4);
            if (d.indexOf('n') !== -1) y1 = Math.min(s1.y + rdy, y2 - 4);
            if (d.indexOf('s') !== -1) y2 = Math.max(s1.y + s1.h + rdy, y1 + 4);
            imSel = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
            imClampSel();
          }
          imRenderSel();
          imRenderTextPrev();
        });
        function imEndDrag() {
          if (imCutDrag) { imCutDrag = null; imCutRenderBox(); }
          if (imDrag && imDrag.kind === 'new' && imSel && (imSel.w < 4 || imSel.h < 4)) imSel = null;
          imDrag = null;
          imRenderSel();
        }
        imStage.addEventListener('pointerup', imEndDrag);
        imStage.addEventListener('pointercancel', imEndDrag);

        /* ---- fixed-stage pinch zoom (display only) ----
           One finger keeps doing the current tool's edit wherever
           the tool has a stage gesture (cut frame/handles, region
           selection, text position); elsewhere — adjust / blur
           tools, or outside the cut frame — a one-finger drag
           pans while zoomed. Two fingers always pinch-zoom (and
           pan by their midpoint), cancelling and reverting any
           one-finger edit that had just started. Edit handlers
           convert through the canvas's transformed bounding
           rect, so image coordinates stay exact at any zoom;
           handles are counter-scaled in CSS (--zoom) to keep a
           constant on-screen grab size. */
        function imCopyRect(r) { return r ? { x: r.x, y: r.y, w: r.w, h: r.h } : null; }
        imZoom = makeStageZoom({
          stage: imStage,
          layer: $('imZoomLayer'),
          mediaBox: $('imMediaBox'),
          getAspect: function () {
            var c = (imTool === 'cut' && !imCutCanvas.classList.contains('hidden'))
              ? imCutCanvas : imCanvas;
            return (c.width && c.height) ? c.width / c.height : 0;
          },
          claimSingle: function (e) {
            if (!imFile) return false;
            if (imTool === 'text' || imTool === 'region') return true;
            if (imTool === 'cut') {
              if (!imCutRect) return false;
              var t = e.target;
              if (t && t.classList && t.classList.contains('im-handle') && t.parentNode === imCutBox) return true;
              var p = imCutEventPos(e);
              return p.x >= imCutRect.x && p.x <= imCutRect.x + imCutRect.w &&
                     p.y >= imCutRect.y && p.y <= imCutRect.y + imCutRect.h;
            }
            return false; // adjust / blur: drag pans while zoomed
          },
          onFirstPointerDown: function () {
            imZoomSnap = {
              sel: imCopyRect(imSel),
              cut: imCopyRect(imCutRect),
              text: imTextPos ? { x: imTextPos.x, y: imTextPos.y } : null
            };
          },
          onPinchStart: function () {
            imDrag = null;
            imCutDrag = null;
            if (imZoomSnap) {
              imSel = imZoomSnap.sel;
              if (imZoomSnap.cut) imCutRect = imZoomSnap.cut;
              imTextPos = imZoomSnap.text;
              imZoomSnap = null;
            }
            imRenderSel();
            imRenderTextPrev();
            if (typeof imCutRenderBox === 'function') imCutRenderBox();
          }
        });

        $('imRegionClear').addEventListener('click', function () { imSel = null; imRenderSel(); });

        /* ---- cut tool: iPhone Photos-style 切り取り ----
           Pipeline (single source of truth for preview AND apply):
             source canvas
               -> flip + 90° rotations (canvas transform)
               -> tilt / straighten (rotate by angle, output is the
                  rotated image's bounding box; transparent corners
                  are meant to be trimmed with the frame)
               -> perspective warp (APPROXIMATION: Canvas 2D has no
                  perspective transform, so the image is sliced into
                  72 thin strips and each strip is drawn scaled
                  linearly across the image — a trapezoidal warp.
                  The same function renders the preview canvas and
                  bakes the applied result, so they always match.)
             -> crop to imCutRect (frame in transformed pixels)   */
        function imCutAspectRatio() {
          if (imCutState.aspect === 'free') return 0;
          if (imCutState.aspect === 'orig') {
            return (imCutTransformed && imCutTransformed.height) ? imCutTransformed.width / imCutTransformed.height : (imCanvas.height ? imCanvas.width / imCanvas.height : 0);
          }
          var parts = imCutState.aspect.split(':');
          return parseFloat(parts[0]) / parseFloat(parts[1]);
        }
        function imCutFitRectToAspect() {
          if (!imCutTransformed || !imCutRect) return;
          var r = imCutAspectRatio();
          if (!r) return;
          var TW = imCutTransformed.width, TH = imCutTransformed.height;
          var w = TW, h = w / r;
          if (h > TH) { h = TH; w = h * r; }
          imCutRect = { x: (TW - w) / 2, y: (TH - h) / 2, w: w, h: h };
        }
        function imCutFixAspect(dir, start) {
          var r = imCutAspectRatio();
          if (!r || !imCutRect || !imCutTransformed) return;
          var TW = imCutTransformed.width, TH = imCutTransformed.height;
          var rect = imCutRect;
          // Derive height from width, anchoring on the dragged edge.
          var h = rect.w / r;
          var y;
          if (dir && dir.indexOf('n') !== -1 && dir.length > 1) { y = rect.y + rect.h - h; }
          else if (dir && dir.indexOf('s') !== -1) { y = rect.y; }
          else if (dir === 'n') { y = rect.y + rect.h - h; }
          else { y = rect.y + (rect.h - h) / 2; }
          if (h > TH) { h = TH; rect.w = h * r; if (dir && dir.indexOf('w') !== -1 && dir.length > 1) rect.x = start.x + start.w - rect.w; }
          if (y < 0) y = 0;
          if (y + h > TH) y = TH - h;
          rect.y = y; rect.h = h;
          if (rect.x < 0) rect.x = 0;
          if (rect.x + rect.w > TW) rect.x = TW - rect.w;
        }
        function imCutWarpVertical(src, perspV) {
          var W = src.width, H = src.height;
          var out = document.createElement('canvas'); out.width = W; out.height = H;
          var ctx = out.getContext('2d');
          var v = perspV / 100 * 0.45;
          var topScale = 1 - v, bottomScale = 1 + v;
          var N = 72, strip = H / N;
          for (var i = 0; i < N; i++) {
            var t = (i + 0.5) / N;
            var scale = topScale + (bottomScale - topScale) * t;
            var dw = W * scale, dx = (W - dw) / 2, sy = i * strip;
            ctx.drawImage(src, 0, sy, W, strip + 0.5, dx, sy, dw, strip + 1);
          }
          return out;
        }
        function imCutWarpHorizontal(src, perspH) {
          var W = src.width, H = src.height;
          var out = document.createElement('canvas'); out.width = W; out.height = H;
          var ctx = out.getContext('2d');
          var v = perspH / 100 * 0.45;
          var leftScale = 1 - v, rightScale = 1 + v;
          var N = 72, strip = W / N;
          for (var i = 0; i < N; i++) {
            var t = (i + 0.5) / N;
            var scale = leftScale + (rightScale - leftScale) * t;
            var dh = H * scale, dy = (H - dh) / 2, sx = i * strip;
            ctx.drawImage(src, sx, 0, strip + 0.5, H, sx, dy, strip + 1, dh);
          }
          return out;
        }
        function imCutComputeTransformed() {
          var src = imCanvas, W = src.width, H = src.height;
          var rot = ((imCutState.rot % 360) + 360) % 360;
          var swap = rot === 90 || rot === 270;
          var base = document.createElement('canvas');
          base.width = swap ? H : W; base.height = swap ? W : H;
          var bctx = base.getContext('2d');
          bctx.translate(base.width / 2, base.height / 2);
          bctx.scale(imCutState.flipH ? -1 : 1, imCutState.flipV ? -1 : 1);
          bctx.rotate(rot * Math.PI / 180);
          bctx.drawImage(src, -W / 2, -H / 2);
          var tilted = base;
          if (imCutState.angle) {
            var rad = imCutState.angle * Math.PI / 180;
            var cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
            var nW = Math.max(1, Math.round(base.width * cos + base.height * sin));
            var nH = Math.max(1, Math.round(base.width * sin + base.height * cos));
            tilted = document.createElement('canvas');
            tilted.width = nW; tilted.height = nH;
            var tctx = tilted.getContext('2d');
            tctx.translate(nW / 2, nH / 2);
            tctx.rotate(rad);
            tctx.drawImage(base, -base.width / 2, -base.height / 2);
          }
          var warped = tilted;
          if (imCutState.perspV) warped = imCutWarpVertical(warped, imCutState.perspV);
          if (imCutState.perspH) warped = imCutWarpHorizontal(warped, imCutState.perspH);
          return warped;
        }
        function imCutRenderBox() {
          var show = imTool === 'cut' && imFile && imCutRect && imCutTransformed;
          imCutBox.classList.toggle('hidden', !show);
          if (show) {
            var TW = imCutTransformed.width, TH = imCutTransformed.height;
            imCutBox.style.left = (imCutRect.x / TW * 100) + '%';
            imCutBox.style.top = (imCutRect.y / TH * 100) + '%';
            imCutBox.style.width = (imCutRect.w / TW * 100) + '%';
            imCutBox.style.height = (imCutRect.h / TH * 100) + '%';
            imCutInfo.textContent = '選択中: ' + Math.round(imCutRect.w) + ' × ' + Math.round(imCutRect.h) + ' px（全体 ' + TW + ' × ' + TH + ' px）';
          }
          if (imCutApplyBtn) imCutApplyBtn.disabled = !show;
        }
        function imCutRenderPreview(keepRect) {
          if (!imFile) return;
          imCutTransformed = imCutComputeTransformed();
          imCutCanvas.width = imCutTransformed.width;
          imCutCanvas.height = imCutTransformed.height;
          imCutCanvas.getContext('2d').drawImage(imCutTransformed, 0, 0);
          if (!keepRect || !imCutRect) {
            imCutRect = { x: 0, y: 0, w: imCutTransformed.width, h: imCutTransformed.height };
            imCutFitRectToAspect();
          } else {
            // Clamp the kept rect into the (possibly resized) frame space.
            imCutRect.x = Math.min(Math.max(imCutRect.x, 0), imCutTransformed.width - 8);
            imCutRect.y = Math.min(Math.max(imCutRect.y, 0), imCutTransformed.height - 8);
            imCutRect.w = Math.min(imCutRect.w, imCutTransformed.width - imCutRect.x);
            imCutRect.h = Math.min(imCutRect.h, imCutTransformed.height - imCutRect.y);
          }
          if (imZoom) imZoom.refresh(); // transformed aspect may differ
          imCutRenderBox();
        }
        function imCutSchedulePreview() {
          if (imCutRaf) return;
          imCutRaf = requestAnimationFrame(function () { imCutRaf = 0; if (imTool === 'cut') imCutRenderPreview(false); });
        }
        function imCutSyncControls() {
          imCutAngle.value = String(imCutState.angle);
          imCutAngleVal.textContent = Number(imCutState.angle).toFixed(1) + '°';
          imCutPerspV.value = String(imCutState.perspV);
          imCutPerspVVal.textContent = String(imCutState.perspV);
          imCutPerspH.value = String(imCutState.perspH);
          imCutPerspHVal.textContent = String(imCutState.perspH);
          imCutFlipHBtn.setAttribute('aria-pressed', imCutState.flipH ? 'true' : 'false');
          imCutFlipVBtn.setAttribute('aria-pressed', imCutState.flipV ? 'true' : 'false');
          document.querySelectorAll('#imCutAspects .xchip').forEach(function (x) {
            x.classList.toggle('active', x.getAttribute('data-aspect') === imCutState.aspect);
          });
        }
        function imCutResetState() {
          imCutState = { angle: 0, rot: 0, flipH: false, flipV: false, perspV: 0, perspH: 0, aspect: 'free' };
          imCutRect = null;
          imCutTransformed = null;
          imCutDrag = null;
          imCutSyncControls();
          imCutRenderBox();
        }
        document.querySelectorAll('#imCutAspects .xchip').forEach(function (b) {
          b.addEventListener('click', function () {
            imCutState.aspect = b.getAttribute('data-aspect');
            imCutSyncControls();
            if (imCutTransformed) { imCutRect = { x: 0, y: 0, w: imCutTransformed.width, h: imCutTransformed.height }; imCutFitRectToAspect(); imCutRenderBox(); }
          });
        });
        imCutAngle.addEventListener('input', function () {
          imCutState.angle = parseFloat(imCutAngle.value) || 0;
          imCutAngleVal.textContent = Number(imCutState.angle).toFixed(1) + '°';
          imCutSchedulePreview();
        });
        imCutPerspV.addEventListener('input', function () {
          imCutState.perspV = parseFloat(imCutPerspV.value) || 0;
          imCutPerspVVal.textContent = String(imCutState.perspV);
          imCutSchedulePreview();
        });
        imCutPerspH.addEventListener('input', function () {
          imCutState.perspH = parseFloat(imCutPerspH.value) || 0;
          imCutPerspHVal.textContent = String(imCutState.perspH);
          imCutSchedulePreview();
        });
        $('imCutRotL').addEventListener('click', function () { imCutState.rot -= 90; imCutRenderPreview(false); });
        $('imCutRotR').addEventListener('click', function () { imCutState.rot += 90; imCutRenderPreview(false); });
        imCutFlipHBtn.addEventListener('click', function () { imCutState.flipH = !imCutState.flipH; imCutSyncControls(); imCutRenderPreview(false); });
        imCutFlipVBtn.addEventListener('click', function () { imCutState.flipV = !imCutState.flipV; imCutSyncControls(); imCutRenderPreview(false); });
        $('imCutReset').addEventListener('click', function () {
          imCutResetState();
          if (imTool === 'cut' && imFile) imCutRenderPreview(false);
        });
        imCutApplyBtn.addEventListener('click', function () {
          if (!imFile || !imCutRect) return;
          if (!imCutTransformed) imCutRenderPreview(true);
          var x = Math.round(imCutRect.x), y = Math.round(imCutRect.y);
          var w = Math.max(1, Math.round(imCutRect.w)), h = Math.max(1, Math.round(imCutRect.h));
          imPushUndo();
          var tmp = document.createElement('canvas');
          tmp.width = w; tmp.height = h;
          tmp.getContext('2d').drawImage(imCutTransformed, x, y, w, h, 0, 0, w, h);
          imCanvas.width = w; imCanvas.height = h;
          imCtx.drawImage(tmp, 0, 0);
          if (imTextPos) { imTextPos.x = Math.min(imTextPos.x, w); imTextPos.y = Math.min(imTextPos.y, h); }
          imCutResetState();
          imAfterEdit(false);
          if (imTool === 'cut') imCutRenderPreview(false);
        });

        /* ---- text ---- */
        // (imTextInput & friends are declared with the element refs
        // at the top of this section — see the note there.)
        function imTextPx() { return Math.max(4, Math.round(imCanvas.width * parseFloat(imTextSize.value) / 100)); }
        function imRenderTextPrev() {
          var show = imTool === 'text' && imFile && imTextPos;
          var txt = imTextInput.value;
          imTextDot.classList.toggle('hidden', !show);
          imTextPrev.classList.toggle('hidden', !show || !txt);
          if (show && imTextPos) {
            var W = imCanvas.width, H = imCanvas.height;
            imTextDot.style.left = (imTextPos.x / W * 100) + '%';
            imTextDot.style.top = (imTextPos.y / H * 100) + '%';
            imTextPrev.style.left = (imTextPos.x / W * 100) + '%';
            imTextPrev.style.top = (imTextPos.y / H * 100) + '%';
            imTextPrev.style.fontSize = (imTextPx() / imScale()) + 'px';
            imTextPrev.style.color = imTextColor;
            imTextPrev.style.fontWeight = imTextBoldBtn.getAttribute('aria-pressed') === 'true' ? '700' : '400';
            imTextPrev.textContent = txt;
          }
          imTextSizeVal.textContent = imFile ? imTextPx() + ' px' : '—';
          imTextAddBtn.disabled = !txt || !imFile;
        }
        imTextInput.addEventListener('input', imRenderTextPrev);
        imTextSize.addEventListener('input', imRenderTextPrev);
        imTextBoldBtn.addEventListener('click', function () {
          var on = imTextBoldBtn.getAttribute('aria-pressed') === 'true';
          imTextBoldBtn.setAttribute('aria-pressed', on ? 'false' : 'true');
          imRenderTextPrev();
        });
        document.querySelectorAll('#imTextColors .im-swatch').forEach(function (b) {
          b.addEventListener('click', function () {
            imTextColor = b.getAttribute('data-color');
            $('imTextColorIn').value = imTextColor;
            document.querySelectorAll('#imTextColors .im-swatch').forEach(function (x) { x.classList.toggle('active', x === b); });
            imRenderTextPrev();
          });
        });
        $('imTextColorIn').addEventListener('input', function () {
          imTextColor = this.value;
          document.querySelectorAll('#imTextColors .im-swatch').forEach(function (x) { x.classList.remove('active'); });
          imRenderTextPrev();
        });
        imTextAddBtn.addEventListener('click', function () {
          var txt = imTextInput.value;
          if (!txt || !imTextPos || !imFile) return;
          imPushUndo();
          var bold = imTextBoldBtn.getAttribute('aria-pressed') === 'true';
          imCtx.font = (bold ? '700 ' : '400 ') + imFont(imTextPx());
          imCtx.fillStyle = imTextColor;
          imCtx.textBaseline = 'alphabetic';
          imCtx.fillText(txt, imTextPos.x, imTextPos.y);
          imAfterEdit(false);
        });

        /* ---- blur helpers ---- */
        // Returns a blurred copy of the current canvas. Uses
        // ctx.filter where available; otherwise approximates the
        // blur by shrinking and re-enlarging with smoothing.
        function imBlurredCopy(radiusCanvasPx) {
          var tmp = document.createElement('canvas');
          tmp.width = imCanvas.width; tmp.height = imCanvas.height;
          var tctx = tmp.getContext('2d');
          if (imFilterOK) {
            tctx.filter = 'blur(' + radiusCanvasPx + 'px)';
            tctx.drawImage(imCanvas, 0, 0);
            tctx.filter = 'none';
          } else {
            var f = Math.max(0.02, 1 / (1 + radiusCanvasPx / 6));
            var small = document.createElement('canvas');
            small.width = Math.max(1, Math.round(tmp.width * f));
            small.height = Math.max(1, Math.round(tmp.height * f));
            var sctx = small.getContext('2d');
            sctx.drawImage(imCanvas, 0, 0, small.width, small.height);
            tctx.imageSmoothingEnabled = true;
            tctx.drawImage(small, 0, 0, tmp.width, tmp.height);
            tctx.drawImage(small, 0, 0, tmp.width, tmp.height);
          }
          return tmp;
        }

        /* ---- whole-image blur (CSS-filter live preview, bake on apply) ---- */
        var imBlurRange = $('imBlurRange'), imBlurVal = $('imBlurVal'), imBlurApply = $('imBlurApply');
        imBlurRange.addEventListener('input', function () {
          var v = parseFloat(imBlurRange.value);
          imBlurVal.textContent = String(v);
          imCanvas.style.filter = v > 0 ? 'blur(' + v + 'px)' : '';
          imBlurApply.disabled = !(v > 0 && imFile);
        });
        imBlurApply.addEventListener('click', function () {
          var v = parseFloat(imBlurRange.value);
          if (!(v > 0) || !imFile) return;
          // Dedicated pre-blur snapshot for "ぼかしを外す" (whole-image
          // blur only; region blur never touches this).
          var snap = document.createElement('canvas');
          snap.width = imCanvas.width; snap.height = imCanvas.height;
          snap.getContext('2d').drawImage(imCanvas, 0, 0);
          imBlurSnapshot = snap;
          imPushUndo();
          var blurred = imBlurredCopy(v * imScale());
          imCtx.drawImage(blurred, 0, 0);
          imBlurRange.value = '0';
          imBlurVal.textContent = '0';
          imBlurApply.disabled = true;
          imBlurRemoveBtn.disabled = false;
          imAfterEdit(false);
        });
        imBlurRemoveBtn.addEventListener('click', function () {
          if (!imBlurSnapshot || !imFile) return;
          // The removal itself goes on the normal undo stack, so
          // Undo brings the blurred state back.
          imPushUndo();
          var snap2 = imBlurSnapshot;
          imBlurSnapshot = null;
          imBlurRemoveBtn.disabled = true;
          imCanvas.width = snap2.width; imCanvas.height = snap2.height;
          imCtx.drawImage(snap2, 0, 0);
          imSel = null;
          imBlurRange.value = '0';
          imBlurVal.textContent = '0';
          imBlurApply.disabled = true;
          imAfterEdit(false);
        });

        /* ---- region effects: mosaic / blur / black / white ---- */
        var imRegionRange = $('imRegionRange'), imRegionVal = $('imRegionVal');
        var imRegionLabel = $('imRegionSliderLabel'), imRegionSliderWrap = $('imRegionSliderWrap');
        var IM_REGION_CONF = {
          mosaic: { label: '粒の粗さ', min: 4, max: 64, val: 14 },
          blur: { label: 'ぼかしの強さ', min: 2, max: 30, val: 10 },
          black: null,
          white: null
        };
        function imSyncRegionConf() {
          var conf = IM_REGION_CONF[imRegionType];
          imRegionSliderWrap.classList.toggle('hidden', !conf);
          if (conf) {
            imRegionLabel.textContent = conf.label;
            imRegionRange.min = String(conf.min);
            imRegionRange.max = String(conf.max);
            imRegionRange.value = String(conf.val);
            imRegionVal.textContent = String(conf.val);
          }
        }
        document.querySelectorAll('#imRegionTypes .xchip').forEach(function (b) {
          b.addEventListener('click', function () {
            imRegionType = b.getAttribute('data-rtype');
            document.querySelectorAll('#imRegionTypes .xchip').forEach(function (x) { x.classList.toggle('active', x === b); });
            imSyncRegionConf();
          });
        });
        imRegionRange.addEventListener('input', function () { imRegionVal.textContent = imRegionRange.value; });
        imSyncRegionConf();
        $('imRegionApply').addEventListener('click', function () {
          if (!imSel || !imFile) return;
          var x = Math.round(imSel.x), y = Math.round(imSel.y);
          var w = Math.max(1, Math.round(imSel.w)), h = Math.max(1, Math.round(imSel.h));
          var v = parseFloat(imRegionRange.value);
          imPushUndo();
          if (imRegionType === 'black' || imRegionType === 'white') {
            imCtx.fillStyle = imRegionType === 'black' ? '#000' : '#fff';
            imCtx.fillRect(x, y, w, h);
          } else if (imRegionType === 'mosaic') {
            var block = Math.max(2, v * imScale());
            var cols = Math.max(1, Math.round(w / block)), rows = Math.max(1, Math.round(h / block));
            var small = document.createElement('canvas');
            small.width = cols; small.height = rows;
            small.getContext('2d').drawImage(imCanvas, x, y, w, h, 0, 0, cols, rows);
            imCtx.save();
            imCtx.imageSmoothingEnabled = false;
            imCtx.drawImage(small, 0, 0, cols, rows, x, y, w, h);
            imCtx.restore();
          } else if (imRegionType === 'blur') {
            var blurred = imBlurredCopy(v * imScale());
            imCtx.save();
            imCtx.beginPath();
            imCtx.rect(x, y, w, h);
            imCtx.clip();
            imCtx.drawImage(blurred, 0, 0);
            imCtx.restore();
          }
          imAfterEdit(false);
        });

        /* ---- adjust (調整): same five sliders as the video
           editor, and brightness+contrast use the video
           preview's exact CSS composition (the shared
           brightContrastLUT). Preview and bake run the EXACT
           same pixel routine (imAdjProcess): the preview
           applies it to a downscaled copy of the canvas (long
           edge capped at IM_ADJ_PREVIEW_MAX, so slider drags
           stay light even on a 12MP photo) and shows that in
           imAdjCanvas instead of imCanvas; "適用" applies it
           at full resolution. What you preview is therefore
           what gets baked.
           The routine follows the order the video export uses
           (lutrgb LUT -> eq saturation -> colortemperature ->
           unsharp): the brightness+contrast LUT, then
           saturation, then temperature channel gains, then an
           unsharp mask. ---- */
        function imAdjValues() {
          return {
            bright: parseInt(imAdjBright.value, 10) || 0,
            contrast: parseInt(imAdjContrast.value, 10) || 0,
            sat: parseInt(imAdjSat.value, 10) || 0,
            temp: parseInt(imAdjTemp.value, 10) || 0,
            sharp: parseInt(imAdjSharp.value, 10) || 0,
            clarity: parseInt(imAdjClarity.value, 10) || 0,
            exposure: parseInt(imAdjExposure.value, 10) || 0,
            hdr: parseInt(imAdjHdr.value, 10) || 0,
            preset1: imPreset1,
            preset1Bright: preset1Bright(imPreset1Bright.value)
          };
        }
        function imAdjIsDefault(a) {
          return a.bright === 0 && a.contrast === 0 && a.sat === 0 && a.temp === 0 && a.sharp === 0 && (a.clarity || 0) === 0 && (a.exposure || 0) === 0 && (a.hdr || 0) === 0 && !a.preset1;
        }
        // Kelvin -> RGB (Tanner Helland approximation), used as
        // per-channel gains relative to 6500K — the same target
        // temperature the video export feeds to FFmpeg's
        // colortemperature (6500 - temp * 27). Gains are softened
        // (pow 0.65).
        function imKelvinRGB(k) {
          var t = k / 100, r, g, b;
          r = t <= 66 ? 255 : 329.698727446 * Math.pow(t - 60, -0.1332047592);
          g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661
                      : 288.1221695283 * Math.pow(t - 60, -0.0755148492);
          b = t >= 66 ? 255 : (t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307);
          function cl(v) { return Math.min(255, Math.max(0, v)); }
          return [cl(r), cl(g), cl(b)];
        }
        // THE adjustment routine, shared by preview and bake.
        // Mutates img (ImageData) in place and returns it.
        function imAdjProcess(img, a) {
          var W = img.width, H = img.height;
          var d = img.data;
          // Brightness+contrast as the shared per-channel LUT:
          // the video preview's CSS brightness() -> contrast()
          // composition exactly (see brightContrastLUT).
          var lut = brightContrastLUT(a.bright, a.contrast, a.exposure, a.hdr);
          var p1Lut = a.preset1 ? preset1CombinedLUT(a.preset1Bright) : null;
          var ch, px;
          var satF = adjSatFactor(a.sat, a.hdr);
          var gains = [1, 1, 1];
          if (a.temp !== 0) {
            var target = imKelvinRGB(6500 - a.temp * 27);
            var base = imKelvinRGB(6500);
            for (ch = 0; ch < 3; ch++) {
              gains[ch] = Math.pow(Math.max(0.05, target[ch]) / Math.max(0.05, base[ch]), 0.65);
            }
          }
          for (px = 0; px < d.length; px += 4) {
            var r = lut[p1Lut ? p1Lut[d[px]] : d[px]], g = lut[p1Lut ? p1Lut[d[px + 1]] : d[px + 1]], b = lut[p1Lut ? p1Lut[d[px + 2]] : d[px + 2]];
            if (Math.abs(satF - 1) > 0.0005) {
              var luma = 0.299 * r + 0.587 * g + 0.114 * b;
              r = luma + (r - luma) * satF;
              g = luma + (g - luma) * satF;
              b = luma + (b - luma) * satF;
            }
            d[px] = r * gains[0]; d[px + 1] = g * gains[1]; d[px + 2] = b * gains[2];
          }
          // Local contrast (clarity/HDR) and sharpness share
          // one separable box-blur unsharp core: a sliding-
          // window blur computed with a (2r+1)-row ring buffer
          // of horizontally-blurred rows — no full-frame copy,
          // so a 12MP photo needs kilobytes here instead of a
          // ~293MB Float32Array, and the preview-size pass
          // stays fast enough for slider drags. Sliding sums
          // are exact integers, so the radius-2 sharpness pass
          // is byte-identical to the previous 5-tap code.
          // Clarity uses a large radius (scaled to the image,
          // so preview and bake match visually) with midtone
          // weighting; sharpness keeps radius 2, unweighted,
          // amount = sharp/100 * 1.5 like the video export's
          // unsharp=5:5:amount.
          var clarityAmt = adjClarityAmount(a.clarity, a.hdr);
          var passes = [];
          if (Math.abs(clarityAmt) > 0.001) {
            passes.push({ radius: Math.max(2, Math.min(48, Math.round(Math.min(W, H) / 40))), amount: clarityAmt, midtone: true });
          }
          if (a.sharp !== 0) passes.push({ radius: 2, amount: adjSharpAmount(a.sharp), midtone: false });
          passes.forEach(function (pass) {
            var R = pass.radius, WIN = 2 * R + 1;
            var ring = [];
            for (var ri = 0; ri < WIN; ri++) ring.push(new Float32Array(W * 3));
            var colSum = new Float64Array(W * 3);
            var nextRow = 0;
            var blurRow = function (r) {
              var out = ring[r % WIN];
              var base = r * W * 4;
              var s0 = 0, s1 = 0, s2 = 0, k, xx, o, x;
              for (k = -R; k <= R; k++) {
                xx = k < 0 ? 0 : (k >= W ? W - 1 : k);
                o = base + xx * 4;
                s0 += d[o]; s1 += d[o + 1]; s2 += d[o + 2];
              }
              out[0] = s0 / WIN; out[1] = s1 / WIN; out[2] = s2 / WIN;
              for (x = 1; x < W; x++) {
                var xo = x - R - 1; if (xo < 0) xo = 0;
                var xi = x + R; if (xi >= W) xi = W - 1;
                var oo = base + xo * 4, oi = base + xi * 4;
                s0 += d[oi] - d[oo];
                s1 += d[oi + 1] - d[oo + 1];
                s2 += d[oi + 2] - d[oo + 2];
                var pp = x * 3;
                out[pp] = s0 / WIN; out[pp + 1] = s1 / WIN; out[pp + 2] = s2 / WIN;
              }
            };
            var clampY = function (yy) { return yy < 0 ? 0 : (yy >= H ? H - 1 : yy); };
            var y, x2, i2;
            var lastInit = Math.min(H - 1, R);
            while (nextRow <= lastInit) { blurRow(nextRow); nextRow++; }
            for (var kk = -R; kk <= R; kk++) {
              var primeRow = ring[clampY(kk) % WIN];
              for (i2 = 0; i2 < W * 3; i2++) colSum[i2] += primeRow[i2];
            }
            for (y = 0; y < H; y++) {
              if (y > 0) {
                var leaveRow = clampY(y - R - 1), enterRow = clampY(y + R);
                // Subtract the leaving row before blurRow() may
                // overwrite its ring slot with the entering row.
                var leave = ring[leaveRow % WIN];
                for (i2 = 0; i2 < W * 3; i2++) colSum[i2] -= leave[i2];
                while (nextRow <= enterRow) { blurRow(nextRow); nextRow++; }
                var enter = ring[enterRow % WIN];
                for (i2 = 0; i2 < W * 3; i2++) colSum[i2] += enter[i2];
              }
              var base2 = y * W * 4;
              for (x2 = 0; x2 < W; x2++) {
                var idx = base2 + x2 * 4;
                if (d[idx + 3] === 0) continue;
                var pp2 = x2 * 3;
                var amt = pass.amount;
                if (pass.midtone) {
                  var L = (0.299 * d[idx] + 0.587 * d[idx + 1] + 0.114 * d[idx + 2]) / 255;
                  amt *= 1 - Math.abs(2 * L - 1);
                }
                d[idx]     = d[idx]     + amt * (d[idx]     - colSum[pp2] / WIN);
                d[idx + 1] = d[idx + 1] + amt * (d[idx + 1] - colSum[pp2 + 1] / WIN);
                d[idx + 2] = d[idx + 2] + amt * (d[idx + 2] - colSum[pp2 + 2] / WIN);
              }
            }
          });
          return img;
        }
        function imAdjHidePreview() {
          imAdjCanvas.classList.add('hidden');
          // In the cut tool the main canvas stays hidden behind
          // the cut canvas; everywhere else it comes back.
          if (imTool !== 'cut') imCanvas.classList.remove('hidden');
        }
        function imAdjEnsurePreviewSrc() {
          if (imAdjPreviewSrc) return imAdjPreviewSrc;
          var W = imCanvas.width, H = imCanvas.height;
          var scale = Math.min(1, IM_ADJ_PREVIEW_MAX / Math.max(W, H));
          var w = Math.max(1, Math.round(W * scale));
          var h = Math.max(1, Math.round(H * scale));
          var c = document.createElement('canvas');
          c.width = w; c.height = h;
          var ctx = c.getContext('2d');
          ctx.imageSmoothingEnabled = true;
          if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(imCanvas, 0, 0, w, h);
          imAdjPreviewSrc = c;
          return c;
        }
        function imAdjRenderPreview() {
          if (imTool !== 'adjust' || !imFile) { imAdjHidePreview(); return; }
          var a = imAdjValues();
          if (imAdjIsDefault(a)) { imAdjHidePreview(); return; }
          var src = imAdjEnsurePreviewSrc();
          imAdjCanvas.width = src.width;
          imAdjCanvas.height = src.height;
          var ctx = imAdjCanvas.getContext('2d');
          ctx.drawImage(src, 0, 0);
          var img = ctx.getImageData(0, 0, src.width, src.height);
          imAdjProcess(img, a);
          ctx.putImageData(img, 0, 0);
          imAdjCanvas.classList.remove('hidden');
          imCanvas.classList.add('hidden');
        }
        function imAdjPreview() {
          var a = imAdjValues();
          imAdjBrightVal.textContent = (a.bright > 0 ? '+' : '') + a.bright;
          imAdjContrastVal.textContent = (a.contrast > 0 ? '+' : '') + a.contrast;
          imAdjSatVal.textContent = (a.sat > 0 ? '+' : '') + a.sat;
          imAdjTempVal.textContent = (a.temp > 0 ? '+' : '') + a.temp;
          imAdjSharpVal.textContent = (a.sharp > 0 ? '+' : '') + a.sharp;
          imAdjExposureVal.textContent = (a.exposure > 0 ? '+' : '') + a.exposure;
          imAdjClarityVal.textContent = (a.clarity > 0 ? '+' : '') + a.clarity;
          imAdjHdrVal.textContent = (a.hdr > 0 ? '+' : '') + a.hdr;
          imPreset1BrightVal.textContent = a.preset1Bright.toFixed(1);
          imPreset1Btn.classList.toggle('active', imPreset1);
          imPreset1Btn.setAttribute('aria-pressed', imPreset1 ? 'true' : 'false');
          imAdjApplyBtn.disabled = !imFile || imAdjIsDefault(a);
          if (imTool !== 'adjust' || !imFile || imAdjIsDefault(a)) { imAdjHidePreview(); return; }
          // Until the first preview frame lands, keep the main
          // canvas up so the stage does not collapse for a frame
          // when entering the tool from 切り取り.
          if (imAdjCanvas.classList.contains('hidden')) imCanvas.classList.remove('hidden');
          // Throttle slider drags to one render per frame; the
          // render reads the latest slider values when it fires.
          if (imAdjRaf) return;
          imAdjRaf = requestAnimationFrame(function () {
            imAdjRaf = 0;
            imAdjRenderPreview();
          });
        }
        function imAdjResetSliders() {
          imAdjBright.value = '0'; imAdjContrast.value = '0'; imAdjSat.value = '0';
          imAdjTemp.value = '0'; imAdjSharp.value = '0';
          imAdjExposure.value = '0'; imAdjClarity.value = '0'; imAdjHdr.value = '0';
          imPreset1 = false; imPreset1Bright.value = '1';
          imAdjPreview();
        }
        [imAdjBright, imAdjContrast, imAdjSat, imAdjTemp, imAdjSharp, imAdjExposure, imAdjClarity, imAdjHdr, imPreset1Bright].forEach(function (el) {
          el.addEventListener('input', imAdjPreview);
        });
        imPreset1Btn.addEventListener('click', function () {
          imPreset1 = !imPreset1;
          imAdjPreview();
        });
        $('imAdjReset').addEventListener('click', function () {
          imAdjResetSliders();
        });
        imAdjApplyBtn.addEventListener('click', function () {
          if (!imFile) return;
          var a = imAdjValues();
          if (imAdjIsDefault(a)) return;
          imPushUndo();
          var img = imCtx.getImageData(0, 0, imCanvas.width, imCanvas.height);
          imAdjProcess(img, a);
          imCtx.putImageData(img, 0, 0);
          imAdjResetSliders();
          imAfterEdit(false);
        });

        /* ---- save (PNG lossless by default, JPEG optional) ---- */
        var imSaveBtn = $('imSaveBtn'), imDownloadBtn = $('imDownloadBtn');
        document.querySelectorAll('#imFormatChips .xchip').forEach(function (b) {
          b.addEventListener('click', function () {
            imSaveFormat = b.getAttribute('data-fmt');
            document.querySelectorAll('#imFormatChips .xchip').forEach(function (x) { x.classList.toggle('active', x === b); });
            $('imJpegQualityWrap').classList.toggle('hidden', imSaveFormat !== 'jpeg');
            $('imSaveBtnNote').textContent = imSaveFormat === 'jpeg' ? 'JPEGで保存' : 'PNGで保存（無劣化）';
            $('imSaveNote').textContent = imSaveFormat === 'jpeg'
              ? 'JPEG で書き出します。画質を上げるほどファイルは大きくなります（JPEG は保存時に再圧縮されます）。'
              : 'PNG で書き出すため、JPEG の画像も再圧縮されずに保存できます。';
            imSaveDirty = true;
            imSyncOutName();
            if (imFile) imAfterEdit(true);
          });
        });
        $('imJpegQuality').addEventListener('input', function () {
          $('imJpegQualityVal').textContent = $('imJpegQuality').value;
          imSaveDirty = true;
        });
        function imPrepareSave() {
          return new Promise(function (resolve, reject) {
            if (imSaveBlob && !imSaveDirty) { resolve(imSaveBlob); return; }
            var mime = imSaveFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
            var quality = parseInt($('imJpegQuality').value, 10) / 100;
            var src = imCanvas;
            if (imSaveFormat === 'jpeg') {
              // JPEG has no alpha channel: flatten onto white so
              // transparent pixels do not turn black.
              src = document.createElement('canvas');
              src.width = imCanvas.width; src.height = imCanvas.height;
              var sctx = src.getContext('2d');
              sctx.fillStyle = '#ffffff';
              sctx.fillRect(0, 0, src.width, src.height);
              sctx.drawImage(imCanvas, 0, 0);
            }
            function got(blob) {
              if (!blob) { reject(new Error('encode')); return; }
              imSaveBlob = blob;
              imSaveDirty = false;
              if (imSaveURL) URL.revokeObjectURL(imSaveURL);
              imSaveURL = URL.createObjectURL(blob);
              imDownloadBtn.href = imSaveURL;
              imDownloadBtn.setAttribute('download', imOutName);
              resolve(blob);
            }
            if (src.toBlob) {
              if (imSaveFormat === 'jpeg') src.toBlob(got, mime, quality);
              else src.toBlob(got, mime);
            } else {
              try {
                var dataUrl = imSaveFormat === 'jpeg' ? src.toDataURL(mime, quality) : src.toDataURL(mime);
                var bin = atob(dataUrl.split(',')[1]);
                var arr = new Uint8Array(bin.length);
                for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                got(new Blob([arr], { type: mime }));
              } catch (e) { reject(e); }
            }
          });
        }
        function imShareImage(blob) {
          var file = null;
          try { file = new File([blob], imOutName, { type: imSaveFormat === 'jpeg' ? 'image/jpeg' : 'image/png' }); } catch (e) { file = null; }
          if (file && navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
            navigator.share({ files: [file], title: imOutName }).catch(function (err) {
              if (err && err.name !== 'AbortError') {
                showImError('共有に失敗しました（編集は完了しています）。Download から保存してください。\n' + (err && err.message ? err.message : err));
              }
            });
          } else {
            imDownloadBtn.click();
          }
        }
        imSaveBtn.addEventListener('click', function () {
          if (!imFile) return;
          hideImError();
          imPrepareSave().then(imShareImage, function () {
            showImError('画像の書き出しに失敗しました');
          });
        });
        imDownloadBtn.addEventListener('click', function (e) {
          if (!imFile) { e.preventDefault(); return; }
          if (imSaveDirty || !imSaveBlob) {
            e.preventDefault();
            imPrepareSave().then(function () { imDownloadBtn.click(); }, function () {
              showImError('画像の書き出しに失敗しました');
            });
          }
        });

        /* ---- full reset back to the drop screen ---- */
        function imResetToDrop() {
          if (imZoom) imZoom.reset();
          imFile = null;
          imSel = null;
          imDrag = null;
          imUndoStack = [];
          imUndoBtn.disabled = true;
          imTextPos = null;
          imTextInput.value = '';
          imBlurSnapshot = null;
          imBlurRemoveBtn.disabled = true;
          if (typeof imCutResetState === 'function') imCutResetState();
          imBlurRange.value = '0';
          imBlurVal.textContent = '0';
          imCanvas.style.filter = '';
          imCanvas.width = 300; imCanvas.height = 150;
          imSaveBlob = null; imSaveDirty = true;
          if (imSaveURL) { URL.revokeObjectURL(imSaveURL); imSaveURL = null; }
          imDownloadBtn.removeAttribute('href');
          imPanel.classList.add('hidden');
          imDrop.classList.remove('hidden');
          imCanvas.classList.remove('hidden');
          imAdjCanvas.classList.add('hidden');
          imAdjPreviewSrc = null;
          imCutCanvas.classList.add('hidden');
          imCutBox.classList.add('hidden');
          imAdjResetSliders();
          if (typeof imSetTool === 'function') { try { imSetTool('cut'); } catch (e) {} }
          hideImError();
          imRenderTextPrev();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        var imConfirmBackdrop = $('imConfirmBackdrop');
        $('imFileResetBtn').addEventListener('click', function () {
          if (!imFile) return;
          imConfirmBackdrop.classList.remove('hidden');
        });
        $('imConfirmCancel').addEventListener('click', function () { imConfirmBackdrop.classList.add('hidden'); });
        imConfirmBackdrop.addEventListener('click', function (e) { if (e.target === imConfirmBackdrop) imConfirmBackdrop.classList.add('hidden'); });
        $('imConfirmOk').addEventListener('click', function () {
          imConfirmBackdrop.classList.add('hidden');
          imResetToDrop();
        });
      })();
