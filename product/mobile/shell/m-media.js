'use strict';
// 手机只把本地生成的 blob: 地址交给图片和播放器。媒体路径、Range 及其回话始终在加密通道里。
// 本机的低清预览是分片 MP4，可在下载下一段的同时播放。原片格式不合适时由窗口请求同一份预览。
(() => {
  const CHUNK = 384 * 1024, SMALL = 2 << 20, IMAGE_MAX = 32 << 20;
  const failed = () => Error('这段内容暂时打不开，请检查电脑和手机的网络，或到电脑上看。');
  function codec(type, first) {
    if (type === 'video/webm') return 'video/webm; codecs="vp9, opus"';
    if (type === 'audio/mpeg') return type;
    if (type !== 'video/mp4') return '';
    const header = new TextDecoder('latin1').decode(first);
    const avc = header.indexOf('avcC');
    if (!header.includes('mvex') || avc < 0) return '';
    const profile = Array.from(first.subarray(avc + 5, avc + 8), n => n.toString(16).padStart(2, '0')).join('');
    return 'video/mp4; codecs="avc1.' + profile + (header.includes('mp4a') ? ', mp4a.40.2' : '') + '"';
  }
  function media(fetch) {
    async function mediaURL(path, type, { signal, element, fail, thumbnail } = {}) {
      if (signal?.aborted) throw signal.reason;
      function own(blob) {
        if (signal?.aborted) throw signal.reason;
        const url = URL.createObjectURL(blob);
        signal?.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
        // 系统解码器有时既不开播也不报错。取帧有自己的短超时，播放器另看加载和卡顿。
        if (element && !thumbnail) {
          let timer;
          const clear = () => { clearTimeout(timer); timer = null; };
          const wait = () => { timer ??= setTimeout(() => { if (!signal?.aborted) fail?.(failed()); }, 25000); };
          const events = { load: clear, loadeddata: clear, playing: clear, canplay: clear, waiting: wait, error: clear,
            loadedmetadata() { if (element.paused && !element.autoplay) clear(); },
            stalled() { if (!element.paused) wait(); } };
          for (const [event, fn] of Object.entries(events)) element.addEventListener(event, fn);
          signal?.addEventListener('abort', () => {
            clear();
            for (const [event, fn] of Object.entries(events)) element.removeEventListener(event, fn);
          }, { once: true });
          wait();
        }
        return url;
      }
      if (type === 'image') {
        const r = await fetch(path, { signal, timeout: 30000 });
        if (r.ok && r.headers.get('content-type')?.startsWith('image/')) return own(await r.blob());
        if (r.status !== 413) throw failed();
      }
      let size, mime, tag, at = 0;
      async function read() {
        const range = 'bytes=' + at + '-' + (at + CHUNK - 1);
        const r = await fetch(path, { signal, headers: { range }, timeout: 20000 });
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get('content-range'));
        if (r.status !== 206 || !m || Number(m[1]) !== at || !Number.isSafeInteger(Number(m[3])) ||
            Number(m[2]) !== Math.min(at + CHUNK, Number(m[3])) - 1) throw failed();
        if (size !== undefined && (Number(m[3]) !== size || tag !== r.headers.get('etag') || mime !== r.headers.get('content-type'))) throw failed();
        size = Number(m[3]); tag = r.headers.get('etag'); mime = r.headers.get('content-type');
        const bytes = new Uint8Array(await r.arrayBuffer());
        if (!bytes.length || bytes.length !== Number(m[2]) - at + 1 || signal?.aborted) throw failed();
        at += bytes.length;
        return bytes;
      }
      const first = await read();
      if (type === 'image') {
        if (!mime?.startsWith('image/') || size > IMAGE_MAX) throw failed();
        const chunks = [first];
        while (at < size) chunks.push(await read());
        return own(new Blob(chunks, { type: mime }));
      }
      const Source = globalThis.MediaSource || globalThis.ManagedMediaSource;
      const format = codec(mime, first);
      if (at === size || !format || !Source?.isTypeSupported(format)) {
        // 普通 MP4 若索引在片头，手机可直接用第一片画封面，避免为了缩略图下载整部视频。
        if (thumbnail && size > SMALL && mime === 'video/mp4') {
          const header = new TextDecoder('latin1').decode(first);
          if (header.includes('moov') && header.indexOf('moov') < header.indexOf('mdat'))
            return own(new Blob([first], { type: mime }));
        }
        // 短片、音频可直接交给系统解码。长片不把整份原片拖进内存。
        if (size > SMALL) throw failed();
        const chunks = [first];
        while (at < size) chunks.push(await read());
        return own(new Blob(chunks, { type: mime }));
      }
      const source = new Source();
      if (element && !globalThis.MediaSource) element.disableRemotePlayback = true;
      let buffer, fetching = false, ended = false, stalled, rewind = false;
      function finish(bad) {
        if (ended) return;
        ended = true;
        clearTimeout(stalled);
        element?.removeEventListener('timeupdate', pump);
        element?.removeEventListener('seeking', seeking);
        if (bad && !signal?.aborted) fail?.(failed());
      }
      function watch() {
        clearTimeout(stalled);
        stalled = setTimeout(() => finish(true), 25000);
      }
      // 播过的前段会被丢掉省内存。往回拖到丢掉的地方或播完重播时，清空缓冲从头再拉。
      function seeking() {
        const ranges = buffer?.buffered;
        if (!ranges?.length || ranges.start(0) - element.currentTime <= 1) return;
        rewind = true;
        pump();
      }
      async function pump() {
        if (ended || fetching || !buffer || buffer.updating) return;
        if (rewind) {
          rewind = false;
          const ranges = buffer.buffered;
          if (ranges.length) {
            // 分段是按字节切的，上一段可能停在半个数据块里：先让解析器从头认，再从文件开头追加。
            // 已读完收尾（ended）时解析器停在文件末尾，不用重置；remove 会让媒体源自己回到 open。
            try {
              if (source.readyState === 'open') buffer.abort();
              at = 0; watch();
              buffer.remove(0, ranges.end(ranges.length - 1));
            } catch { finish(true); }
            return;
          }
        }
        if (source.readyState !== 'open') return;
        fetching = true;
        try {
          if (at === size) { source.endOfStream(); clearTimeout(stalled); return; }
          const time = element?.currentTime || 0, ranges = buffer.buffered;
          if (ranges.length && time - ranges.start(0) > 40) { buffer.remove(0, time - 15); return; }
          if (ranges.length && ranges.end(ranges.length - 1) - time > 20) { clearTimeout(stalled); return; }
          const piece = await read();
          if (!ended) { watch(); buffer.appendBuffer(piece); }
        } catch { finish(true); }
        finally { fetching = false; }
      }
      signal?.addEventListener('abort', () => finish(false), { once: true });
      element?.addEventListener('timeupdate', pump);
      element?.addEventListener('seeking', seeking);
      source.addEventListener('sourceopen', () => {
        if (ended) return;
        try {
          buffer = source.addSourceBuffer(format);
          buffer.addEventListener('error', () => finish(true));
          buffer.addEventListener('updateend', pump);
          buffer.appendBuffer(first);
        } catch { finish(true); }
      }, { once: true });
      watch();
      return own(source);
    }
    return { mediaURL };
  }
  globalThis.LoopPhoneShell.media = media;
})();
