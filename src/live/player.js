const START_TIMEOUT = 15_000;
const STALL_TIMEOUT = 20_000;
const MAX_CDN_ATTEMPTS = 3;
const MAX_RECONNECTS = 2;
const HEALTHY_INTERVAL = 60_000;

let libraryLoading;

class LivePlaybackError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function loadMpegts() {
  if (globalThis.mpegts) return Promise.resolve(globalThis.mpegts);
  if (!libraryLoading) {
    libraryLoading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('../../vendor/mpegts/mpegts.js', import.meta.url).href;
      script.onload = () => resolve(globalThis.mpegts);
      script.onerror = () => reject(new LivePlaybackError('unsupported', '无法加载本地直播播放器'));
      document.head.append(script);
    }).catch(error => {
      libraryLoading = undefined;
      throw error;
    });
  }
  return libraryLoading;
}

// Inspect the same bytes consumed by the demuxer. Reject mixed video streams
// before forwarding them, and measure encoded audio independently of CDN speed.
class AudioFlvInspector {
  constructor(onBitrate) {
    this.header = new Uint8Array(11);
    this.headerLength = 0;
    this.stage = 'file';
    this.remaining = 0;
    this.audioBytes = 0;
    this.firstTimestamp = null;
    this.onBitrate = onBitrate;
  }

  inspect(bytes) {
    let offset = 0;
    while (offset < bytes.length) {
      if (this.remaining) {
        const count = Math.min(this.remaining, bytes.length - offset);
        if (this.stage === 'payload' && this.tagType === 8 && this.payloadRead < 2) {
          const headerBytes = Math.min(count, 2 - this.payloadRead);
          for (let index = 0; index < headerBytes; index += 1) {
            this.audioHeader[this.payloadRead + index] = bytes[offset + index];
          }
        }
        this.payloadRead += count;
        this.remaining -= count;
        offset += count;
        if (this.remaining) continue;
        if (this.stage === 'payload') {
          this.recordAudio();
          this.stage = 'previous';
          this.remaining = 4;
        } else {
          this.stage = 'tag';
          this.headerLength = 0;
        }
        continue;
      }

      const length = this.stage === 'file' ? 9 : 11;
      const count = Math.min(length - this.headerLength, bytes.length - offset);
      this.header.set(bytes.subarray(offset, offset + count), this.headerLength);
      this.headerLength += count;
      offset += count;
      if (this.headerLength < length) continue;
      if (this.stage === 'file') {
        const header = this.header;
        if (header[0] !== 70 || header[1] !== 76 || header[2] !== 86 || header[3] !== 1) {
          throw new LivePlaybackError('no-audio', '直播返回的内容不是可播放的 FLV 音频');
        }
        if ((header[4] & 1) || !(header[4] & 4)) {
          throw new LivePlaybackError('no-audio', '该直播线路未提供独立音频');
        }
        const dataOffset = new DataView(header.buffer).getUint32(5);
        if (dataOffset < 9 || dataOffset > 1_024) {
          throw new LivePlaybackError('no-audio', '直播音频头无效');
        }
        this.stage = 'previous';
        this.remaining = dataOffset - 9 + 4;
        this.payloadRead = 0;
      } else {
        this.tagType = this.header[0] & 31;
        if (this.tagType === 9) {
          throw new LivePlaybackError('no-audio', '直播线路包含视频，已停止接收');
        }
        this.tagSize = (this.header[1] << 16) | (this.header[2] << 8) | this.header[3];
        if (![8, 18].includes(this.tagType) || this.tagSize > 1_048_576 || this.tagSize < 1) {
          throw new LivePlaybackError('no-audio', '直播音频数据无效');
        }
        this.timestamp = ((this.header[7] * 0x1000000) +
          (this.header[4] << 16) + (this.header[5] << 8) + this.header[6]) >>> 0;
        this.audioHeader = new Uint8Array(2);
        this.payloadRead = 0;
        this.remaining = this.tagSize;
        this.stage = 'payload';
      }
    }
  }

  recordAudio() {
    if (this.tagType !== 8) return;
    const format = this.audioHeader[0] >> 4;
    if (format === 10 && this.audioHeader[1] !== 1) return;
    const payloadBytes = this.tagSize - (format === 10 ? 2 : 1);
    if (payloadBytes <= 0) return;
    if (this.firstTimestamp === null || this.timestamp < this.firstTimestamp) {
      this.firstTimestamp = this.timestamp;
      this.audioBytes = 0;
      return;
    }
    this.audioBytes += payloadBytes;
    const elapsed = this.timestamp - this.firstTimestamp;
    if (elapsed >= 5_000) {
      this.onBitrate(Math.round(this.audioBytes * 8 / elapsed));
      this.audioBytes = 0;
      this.firstTimestamp = this.timestamp;
    }
  }
}

function audioOnlyLoader(library, signal, report, onBitrate) {
  return class extends library.BaseLoader {
    constructor() {
      super('verified-live-audio');
      this._needStash = true;
      this.onAbort = () => this.abort();
      signal.addEventListener('abort', this.onAbort, { once: true });
    }

    open(source) {
      this.abort();
      this.abortController = new AbortController();
      const { signal } = this.abortController;
      this._status = library.LoaderStatus.kConnecting;
      this.read(source.url, signal).catch(error => {
        if (signal.aborted) return;
        this._status = library.LoaderStatus.kError;
        report(error);
        // Reporting can synchronously unload this loader during a reconnect.
        if (!signal.aborted) {
          try {
            this._onError?.(library.LoaderErrors.EXCEPTION, { code: -1, msg: error.message });
          } catch {
            // The controller already received the failure and owns recovery.
          }
        }
      });
    }

    async read(url, signal) {
      const response = await fetch(url, {
        signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
      });
      if (!response.ok || !response.body) {
        const code = [401, 429, 412].includes(response.status) ? 'blocked' : 'network';
        throw new LivePlaybackError(code, `直播音频请求失败（HTTP ${response.status}）`);
      }
      const inspector = new AudioFlvInspector(onBitrate);
      const reader = response.body.getReader();
      let received = 0;
      this._status = library.LoaderStatus.kBuffering;
      try {
        while (true) {
          const { done, value } = await reader.read();
          signal.throwIfAborted();
          if (done) {
            this._status = library.LoaderStatus.kComplete;
            this._onComplete?.(0, received - 1);
            return;
          }
          inspector.inspect(value);
          const start = received;
          received += value.byteLength;
          const buffer = value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
            ? value.buffer : value.slice().buffer;
          this._onDataArrival?.(buffer, start, received);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }

    abort() {
      this.abortController?.abort();
      this.abortController = undefined;
      this._status = library.LoaderStatus.kIdle;
    }

    destroy() {
      this.abort();
      signal.removeEventListener('abort', this.onAbort);
      super.destroy();
    }
  };
}

/**
 * resolve(input, { signal }) returns { room, urls }. Track bitrate is measured
 * encoded audio in kbps, sampleRate is Hz, and unavailable fields remain null.
 */
export function createLivePlayer({ audio, resolve, onState }) {
  let state = {
    live: true, status: 'idle', room: null, roomInput: null, error: null,
    code: null, message: '', track: null, volume: audio.volume,
  };
  let operation;
  let active;
  let cleanup = Promise.resolve();

  const publish = () => onState?.({ ...state });
  const current = session => operation === session && !session.abort.signal.aborted;

  function teardown() {
    const attempt = active;
    active = undefined;
    if (attempt) {
      clearTimeout(attempt.startTimer);
      clearInterval(attempt.watchdog);
      attempt.abort.abort();
      attempt.rejectStart?.(new DOMException('已中止直播', 'AbortError'));
      // mpegts queues demuxer events in microtasks. Let those finish before
      // destroying their emitters, while the loader and media events stop now.
      cleanup = cleanup.then(() => new Promise(resolveCleanup => {
        setTimeout(() => {
          for (const method of ['unload', 'detachMediaElement', 'destroy']) {
            try { attempt.player?.[method](); } catch { /* Release the remaining resources. */ }
          }
          resolveCleanup();
        }, 0);
      }));
    }
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }

  function cancel() {
    operation?.abort.abort();
    operation = undefined;
    teardown();
  }

  function fail(session, error) {
    if (!current(session)) return;
    teardown();
    if (error.room) state.room = error.room;
    state.status = error.code === 'offline' ? 'offline' : 'error';
    state.error = error.code === 'offline' && session.hasPlayed
      ? '直播已下播' : error.message || '无法播放直播音频，请重试';
    state.code = error.code || 'network';
    state.message = '';
    publish();
  }

  async function reconnect(session, error) {
    if (!current(session) || session.reconnecting) return;
    session.reconnecting = true;
    if (Date.now() - session.playingSince >= HEALTHY_INTERVAL) session.reconnects = 0;
    teardown();
    if (session.reconnects >= MAX_RECONNECTS || ['blocked', 'auth', 'rate-limit'].includes(error.code)) {
      fail(session, error);
      return;
    }
    session.reconnects += 1;
    state.status = 'loading';
    state.error = null;
    state.track = null;
    state.message = '直播连接已断开，正在重新连接…';
    publish();
    await new Promise(resolveDelay => {
      const signal = session.abort.signal;
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolveDelay();
      }
      const timer = setTimeout(finish, 1_000);
      signal.addEventListener('abort', finish, { once: true });
    });
    if (current(session)) await connect(session);
  }

  function openCandidate(session, library, url) {
    return new Promise((resolveStart, rejectStart) => {
      const attempt = {
        abort: new AbortController(), ready: false, failed: false, rejectStart,
        lastTime: 0, progressedAt: Date.now(),
      };
      active = attempt;
      const valid = () => current(session) && active === attempt && !attempt.failed;
      function broken(error) {
        if (!valid()) return;
        attempt.failed = true;
        if (attempt.ready) void reconnect(session, error);
        else rejectStart(error);
      }
      function started() {
        if (!valid() || attempt.ready) return;
        attempt.ready = true;
        attempt.rejectStart = undefined;
        clearTimeout(attempt.startTimer);
        session.playingSince = Date.now();
        session.hasPlayed = true;
        session.reconnecting = false;
        state.status = 'playing';
        state.message = '';
        publish();
        resolveStart();
      }
      function audioInfo(info) {
        if (!valid()) return;
        if (info.hasVideo || info.hasAudio === false) {
          broken(new LivePlaybackError('no-audio', '该直播线路未提供独立音频'));
          return;
        }
        state.track = {
          codec: info.audioCodec || null,
          sampleRate: info.audioSampleRate || null,
          channels: info.audioChannelCount || null,
          bitrate: state.track?.bitrate ?? null,
        };
        publish();
      }
      const loader = audioOnlyLoader(library, attempt.abort.signal, broken, bitrate => {
        if (!valid()) return;
        state.track = { codec: null, sampleRate: null, channels: null, ...state.track, bitrate };
        publish();
      });
      try {
        attempt.player = library.createPlayer({
          type: 'flv', isLive: true, hasAudio: true, hasVideo: false, url,
        }, {
          customLoader: loader, enableWorker: false, enableWorkerForMSE: false,
          lazyLoad: false, enableStashBuffer: false, deferLoadAfterSourceOpen: false,
          autoCleanupSourceBuffer: true, autoCleanupMaxBackwardDuration: 60,
          autoCleanupMinBackwardDuration: 20, liveSync: false,
        });
        attempt.player.on(library.Events.ERROR, (_type, _detail, info) => {
          broken(new LivePlaybackError('network', info?.msg || '直播音频连接异常'));
        });
        attempt.player.on(library.Events.MEDIA_INFO, audioInfo);
        attempt.player.on(library.Events.LOADING_COMPLETE, () => {
          broken(new LivePlaybackError('network', '直播音频连接已结束'));
        });
        audio.addEventListener('playing', started, { signal: attempt.abort.signal });
        audio.addEventListener('error', () => {
          broken(new LivePlaybackError('network', '浏览器无法播放这条直播音频'));
        }, { signal: attempt.abort.signal });
        audio.addEventListener('ended', () => {
          broken(new LivePlaybackError('network', '直播音频连接已结束'));
        }, { signal: attempt.abort.signal });
        audio.addEventListener('pause', () => {
          if (valid() && attempt.ready && audio.paused && !audio.ended) pause();
        }, { signal: attempt.abort.signal });
        attempt.startTimer = setTimeout(() => {
          broken(new LivePlaybackError(state.track ? 'network' : 'no-audio',
            state.track ? '等待直播音频播放超时' : '该直播线路没有可播放的音频'));
        }, START_TIMEOUT);
        attempt.watchdog = setInterval(() => {
          if (!valid() || !attempt.ready) return;
          if (audio.currentTime !== attempt.lastTime) {
            attempt.lastTime = audio.currentTime;
            attempt.progressedAt = Date.now();
          } else if (Date.now() - attempt.progressedAt > STALL_TIMEOUT) {
            broken(new LivePlaybackError('network', '直播音频已停止响应'));
          }
        }, 2_000);
        attempt.player.attachMediaElement(audio);
        attempt.player.load();
        Promise.resolve(attempt.player.play()).catch(error => {
          if (error.name === 'NotAllowedError') {
            broken(new LivePlaybackError('autoplay', '请点击播放，开始收听直播'));
          } else {
            broken(new LivePlaybackError('network', error.message || '直播音频启动失败'));
          }
        });
      } catch (error) {
        broken(error);
      }
    });
  }

  async function connect(session) {
    try {
      const library = await loadMpegts();
      session.abort.signal.throwIfAborted();
      if (!library || !globalThis.MediaSource?.isTypeSupported('audio/mp4; codecs="mp4a.40.2"')) {
        throw new LivePlaybackError('unsupported', '当前浏览器不支持直播音频播放');
      }
      for (let refresh = 0; refresh < 2; refresh += 1) {
        const resolved = await resolve(session.input, { signal: session.abort.signal });
        session.abort.signal.throwIfAborted();
        if (!current(session)) return;
        state.room = resolved.room;
        state.track = null;
        publish();
        const urls = [...new Set(resolved.urls)].slice(0, MAX_CDN_ATTEMPTS);
        let lastError = new LivePlaybackError('no-audio', '该直播间未提供独立音频');
        for (const url of urls) {
          session.abort.signal.throwIfAborted();
          teardown();
          await cleanup;
          session.abort.signal.throwIfAborted();
          state.track = null;
          publish();
          try {
            await openCandidate(session, library, url);
            return;
          } catch (error) {
            if (!current(session)) return;
            lastError = error;
            if (['blocked', 'auth', 'rate-limit', 'autoplay', 'unsupported'].includes(error.code)) throw error;
          }
        }
        teardown();
        if (refresh || lastError.code === 'no-audio') throw lastError;
        state.message = '正在刷新直播音频地址…';
        publish();
      }
    } catch (error) {
      if (!current(session)) return;
      if (error.code === 'autoplay') {
        teardown();
        state.status = 'paused';
        state.message = error.message;
        state.error = null;
        publish();
      } else {
        fail(session, error);
      }
    }
  }

  function start(input) {
    cancel();
    const session = { input, abort: new AbortController(), reconnects: 0, reconnecting: false };
    operation = session;
    state = { ...state, status: 'loading', room: null, roomInput: input,
      error: null, code: null, message: '正在连接直播音频…', track: null };
    publish();
    return connect(session);
  }

  function pause() {
    if (state.status !== 'playing' && state.status !== 'loading') return;
    cancel();
    state.status = 'paused';
    state.message = '';
    state.error = null;
    publish();
  }

  function stop() {
    cancel();
    state = { ...state, status: 'idle', room: null, roomInput: null,
      error: null, code: null, message: '', track: null };
    publish();
  }

  function toggle() {
    if (state.status === 'playing' || state.status === 'loading') return pause();
    if (state.roomInput != null) return start(state.roomInput);
  }

  function setVolume(value) {
    if (!Number.isFinite(value)) return;
    state.volume = Math.max(0, Math.min(1, value));
    audio.volume = state.volume;
    publish();
  }

  return { start, toggle, stop, setVolume };
}
