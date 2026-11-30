(() => {
  "use strict";
  const HEADER = 32768;
  const SHARD = 16 * 1024 * 1024;
  const PREFIX = 256 * 1024;
  const WINDOW = 512 * 1024;
  const MAX_SIZE = 256 * 1024 * 1024;
  const encoder = new TextEncoder();

  // Read just enough of a response to authenticate the requested record. Some
  // proxies return HTTP 200 to a Range request: keep that one sequential reader.
  function byteWindow(response, start, limit) {
    let bytes = new Uint8Array(Math.min(limit, PREFIX));
    let used = 0;
    const reader = response.body?.getReader();
    return async function read(offset, count) {
      const end = offset + count - start;
      if (offset < start || end > limit) throw Error("Invalid stream range");
      while (used < end) {
        const next = reader ? await reader.read() : {value:new Uint8Array(await response.arrayBuffer())};
        if (next.done || !next.value?.length || used + next.value.length > limit) throw Error("Invalid stream response");
        const size = used + next.value.length;
        if (bytes.length < size) {
          const expanded = new Uint8Array(Math.min(limit, Math.max(bytes.length * 2, size)));
          expanded.set(bytes); bytes = expanded;
        }
        bytes.set(next.value, used); used = size;
      }
      return bytes.subarray(offset - start, end);
    };
  }

  function openShard(id, part, expected, filePrefix, signal) {
    const path = new URL(filePrefix + id + "-" + part + ".bin", location.href);
    let prefix, block, full, total, active;
    async function request(start, last, requestSignal = signal) {
      const response = await fetch(path, {
        headers:{Range:"bytes=" + start + "-" + last}, signal:requestSignal, credentials:"omit",
        redirect:"error", referrerPolicy:"no-referrer", cache:"default"
      });
      if (response.status === 200) {
        const length = Number(response.headers.get("content-length"));
        const limit = length > 0 && !response.headers.has("content-encoding") ? length : expected;
        if (limit !== expected) throw Error("Invalid stream size");
        full = byteWindow(response, 0, limit);
        return {start:0, end:limit, read:full};
      }
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get("content-range") || "");
      if (response.status !== 206 || !range) throw Error("Stream unavailable");
      const begin = Number(range[1]), end = Number(range[2]) + 1, size = Number(range[3]);
      if (begin !== start || end !== Math.min(last + 1, size) || end <= start ||
          !Number.isSafeInteger(size) || size !== expected || (total && size !== total)) throw Error("Invalid stream range");
      total = size;
      return {start, end, read:byteWindow(response, start, end - start)};
    }
    function cancelBlock() {
      if (!active) return;
      signal.removeEventListener("abort",active.abort);
      active.abort();
      active = block = null;
    }
    function nextBlock(start,last) {
      // Stop a previously requested, partially consumed window on a long seek.
      cancelBlock();
      const child = new AbortController();
      const abort = () => child.abort();
      active = {start, end:last+1, abort};
      signal.addEventListener("abort",abort,{once:true});
      if (signal.aborted) abort();
      return request(start,last,child.signal);
    }
    async function read(start, count) {
      if (!prefix) prefix = await request(0, PREFIX - 1);
      if (full) return full(start, count);
      const current = start < prefix.end ? prefix :
        block && start >= block.start && start < block.end ? block : null;
      const firstBytes = current ? Math.min(count, current.end - start) : 0;
      if (firstBytes === count) return current.read(start,count);
      const rest = start + firstBytes;
      // The overlapping window may still be streaming its last bytes. Finish
      // them before replacing its reader, unless the seek was disjoint.
      const first = firstBytes ? await current.read(start,firstBytes) : null;
      const record = block && rest >= block.start && start + count <= block.end ? block :
        await nextBlock(rest, Math.min(total, Math.max(start + count, rest + WINDOW)) - 1);
      block = record;
      if (full) return full(start, count);
      const tail = await record.read(rest, start + count - rest);
      if (!first) return tail;
      const complete = new Uint8Array(count);
      complete.set(first); complete.set(tail, first.length);
      return complete;
    }
    function seekTo(start) {
      if (!full && active && (start < active.start || start >= active.end)) cancelBlock();
    }
    return {read,seekTo};
  }

  function openFile(id, signal, size) {
    if (!Number.isSafeInteger(size) || size < HEADER || size > MAX_SIZE) throw Error("Invalid stream size");
    const smallParts = size > 8 * 1024 * 1024;
    const width = smallParts ? 3 * 1024 * 1024 : SHARD;
    const prefix = smallParts ? "p-" : "s-";
    let current = -1, shard;
    function section(part) {
      if (part !== current) {
        if (shard) shard.seekTo(Infinity);
        current = part;
        shard = openShard(id, part, Math.min(width, size-part*width), prefix, signal);
      }
      return shard;
    }
    async function read(start, count) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0 ||
          count <= 0 || start+count > size) throw Error("Invalid stream range");
      const part = Math.floor(start/width), offset = start%width;
      const first = Math.min(count, width-offset);
      const bytes = await section(part).read(offset, first);
      if (first === count) return bytes;
      const result = new Uint8Array(count);
      result.set(bytes);
      result.set(await read(start+first, count-first), first);
      return result;
    }
    function seekTo(start) { section(Math.floor(start/width)).seekTo(start%width); }
    return {read,seekTo};
  }

  function validate(info) {
    if (info?.v !== 1 || typeof info.mime !== "string" ||
        !/^video\/mp4;\s*codecs="avc1\.[\da-f]{6},\s*mp4a\.40\.2"$/i.test(info.mime) ||
        !Number.isFinite(info.duration) || info.duration <= 0 ||
        !Array.isArray(info.chunks) || info.chunks.length < 2) throw Error("Invalid stream index");
    let offset = HEADER, prev = -1;
    for (const [index, part] of info.chunks.entries()) {
      if (!Array.isArray(part) || part.length !== 3) throw Error("Invalid stream record");
      const [from, count, time] = part;
      if (from !== offset || !Number.isSafeInteger(count) || count <= 28 ||
          !Number.isFinite(time) || time < 0 || time >= info.duration ||
          (index <= 1 ? time !== 0 : time <= prev)) throw Error("Invalid stream record");
      offset += count; prev = time;
      if (offset > MAX_SIZE) throw Error("Stream too large");
    }
    return info;
  }

  // Resolve after updateend (rather than appendBuffer returning), and tear down
  // listeners if the user switches photographs while a buffer operation is pending.
  function eventAfter(target, name, signal, action) {
    return new Promise((resolve,reject) => {
      function clean() {
        target.removeEventListener(name, done); target.removeEventListener("error", fail);
        signal.removeEventListener("abort", fail);
      }
      function done() { clean(); resolve(); }
      function fail() { clean(); reject(Error("Stream operation interrupted")); }
      if (signal.aborted) return fail();
      target.addEventListener(name, done); target.addEventListener("error", fail);
      signal.addEventListener("abort", fail, {once:true});
      try { action(); } catch (error) { clean(); reject(error); }
    });
  }

  function openRecords(id, key, read) {
    return async (index, start, length) => {
      const packed = await read(start, length);
      return new Uint8Array(await crypto.subtle.decrypt({
        name:"AES-GCM", iv:packed.subarray(0,12),
        additionalData:encoder.encode("album-fast/v1/" + id + "/" + index), tagLength:128
      }, key, packed.subarray(12)));
    };
  }

  async function readIndex(decrypt) {
    const raw = await decrypt("header",0,HEADER);
    try { return validate(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(raw))); }
    finally { raw.fill(0); }
  }

  function attach(video, {id, key, size, signal, onError}) {
    const realm = video.ownerDocument.defaultView;
    const Type = realm.MediaSource || realm.ManagedMediaSource;
    if (!Type || !Type.isTypeSupported || signal.aborted || !/^[0-9a-f]{32}$/.test(id)) return false;
    const source = new Type();
    const url = realm.URL.createObjectURL(source);
    const controller = new AbortController(), life = controller.signal;
    const file = openFile(id,life,size);
    const decrypt = openRecords(id,key,file.read);
    let buffer, info, cursor = 1, generation = 0, busy = false, initialized = false;
    let quotaRetried = false, timer, frameTimer, playTimer;

    function stop() {
      if (life.aborted) return;
      clearTimeout(timer); clearTimeout(frameTimer); clearTimeout(playTimer);
      controller.abort();
      signal.removeEventListener("abort", stop);
      realm.URL.revokeObjectURL(url);
    }
    function fail(error) {
      if (life.aborted) return;
      stop();
      // The owner can still read currentTime/paused/muted before replacing src.
      onError(error);
    }
    function watchdog() {
      clearTimeout(timer);
      timer = setTimeout(() => fail(Error("Stream timed out")), 30000);
    }
    function clearFrameTimer() { clearTimeout(frameTimer); frameTimer = undefined; }
    function expectFrame() {
      if (frameTimer !== undefined || life.aborted) return;
      frameTimer = setTimeout(() => {
        clearFrameTimer();
        if (video.readyState < 2 || video.seeking) fail(Error("Video frame timed out"));
      }, 10000);
    }
    function clearPlayTimer() { clearTimeout(playTimer); playTimer = undefined; }
    function expectPlayback() {
      if (life.aborted || video.paused || playTimer !== undefined) return;
      const position = video.currentTime;
      playTimer = setTimeout(() => {
        clearPlayTimer();
        if (!video.paused && !video.ended && Math.abs(position - video.currentTime) < 0.05) {
          fail(Error("Stream playback stalled"));
        }
      }, 10000);
    }
    function update(fn) { return eventAfter(buffer,"updateend",life,fn); }
    function append(data) { return update(() => buffer.appendBuffer(data)); }
    function segmentAt(t) {
      let i = 1;
      while (i + 1 < info.chunks.length && info.chunks[i+1][2] <= t) i++;
      return i;
    }
    function bufferedAt(t) {
      for (let i=0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= t + 0.08 && video.buffered.end(i) > t + 0.03) return video.buffered.end(i);
      }
      return t;
    }
    function seek() {
      if (!initialized || life.aborted) return;
      if (video.seeking) expectFrame();
      const now = video.currentTime;
      if (!Number.isFinite(now)) return;
      const end = bufferedAt(now);
      cursor = Math.min(info.chunks.length, segmentAt(now));
      while (cursor < info.chunks.length && end > now &&
             (info.chunks[cursor+1]?.[2] ?? info.duration) <= end + 0.09) cursor++;
      if (cursor < info.chunks.length) file.seekTo(info.chunks[cursor][0]);
      generation++; pump();
    }
    function wake() {
      if (!initialized || life.aborted) return;
      // ManagedSourceBuffer may evict data even when JavaScript is paused.
      const t = video.currentTime;
      if (!busy && bufferedAt(t) === t && cursor > segmentAt(t) && !video.ended &&
          t < info.duration - 0.1) { seek(); return; }
      pump();
    }
    async function pump() {
      if (!initialized || busy || life.aborted) return;
      busy = true;
      try {
        while (!life.aborted && cursor < info.chunks.length) {
          const index = cursor;
          const [offset, count, start] = info.chunks[index];
          const time = video.currentTime;
          // Keep a small playable runway when a photo briefly leaves the camera.
          const horizon = video.paused ? 5 : 18;
          if (start > time + horizon) break;
          // Safari asks for data in bursts. Always fill a short runway on a new seek.
          if (source.streaming === false && bufferedAt(time) > time + 5) break;
          const g = generation;
          watchdog();
          const before = performance.now();
          let clear;
          try {
            clear = await decrypt(index,offset,count);
            if (life.aborted) return;
            if (g !== generation) continue;
            // A short opening fragment starts quickly, but the following
            // four-second fragment can take longer to download than it plays.
            // On a slow connection fetch only the missing runway before start.
            if (index === 1 && cursor === 1 && info.chunks.length > 2 && !video.currentTime) {
              const took = performance.now() - before;
              if (took > 300) {
                const [nextOffset,nextSize,firstDuration] = info.chunks[2];
                const bytesPerMs = count/took;
                const extra = Math.ceil(Math.min(nextSize,1200*bytesPerMs,
                  nextSize - (firstDuration*1000-220)*bytesPerMs));
                if (extra > 0) await file.read(nextOffset,extra);
                if (life.aborted || generation !== g) continue;
              }
            }
            await append(clear);
          } catch (err) {
            if (g !== generation && !life.aborted) continue;
            if (err.name !== "QuotaExceededError" || quotaRetried || !buffer.buffered.length ||
                time - buffer.buffered.start(0) < 12) throw err;
            quotaRetried = true;
            await update(() => buffer.remove(0, time - 8));
            continue;
          } finally { clear?.fill(0); }
          if (g === generation) cursor++;
          quotaRetried = false;
        }
        if (!life.aborted && cursor === info.chunks.length && source.readyState === "open") source.endOfStream();
      } catch (error) { fail(error); }
      finally { clearTimeout(timer); busy = false; }
    }
    async function start() {
      watchdog();
      const opened = eventAfter(source, "sourceopen", life, () => {
        video.disableRemotePlayback = true;
        video.setAttribute("disableremoteplayback", "");
        video.preload = "auto";
        video.src = url;
      });
      const header = readIndex(decrypt);
      [info] = await Promise.all([header, opened]);
      if (!Type.isTypeSupported(info.mime)) throw Error("Unsupported stream codec");
      buffer = source.addSourceBuffer(info.mime);
      const init = await decrypt(0,info.chunks[0][0],info.chunks[0][1]);
      try { await append(init); } finally { init.fill(0); }
      source.duration = info.duration;
      initialized = true;
      await pump();
    }
    signal.addEventListener("abort", stop, {once:true});
    for (const name of ["play","timeupdate","waiting"]) video.addEventListener(name,wake,{signal:life});
    video.addEventListener("seeking",seek,{signal:life});
    for (const name of ["loadeddata","playing","seeked"]) video.addEventListener(name,clearFrameTimer,{signal:life});
    for (const name of ["play","waiting","seeked"]) video.addEventListener(name,expectPlayback,{signal:life});
    for (const name of ["pause","ended","seeking"]) video.addEventListener(name,clearPlayTimer,{signal:life});
    video.addEventListener("error",() => fail(Error("Stream playback error")),{signal:life});
    source.addEventListener("startstreaming",wake,{signal:life});
    expectFrame();
    start().catch(fail);
    return true;
  }
  async function movieBlob(id, key, size, signal, opening) {
    const file = openFile(id, signal, size);
    const decrypt = openRecords(id, key, file.read);
    const index = await readIndex(decrypt);
    const chunks = opening ? index.chunks.slice(0,3) : index.chunks;
    const parts = [];
    for (const [i,[offset,count]] of chunks.entries()) {
      if (signal.aborted) throw Error("Closed");
      parts.push(await decrypt(i,offset,count));
    }
    return new Blob(parts,{type:"video/mp4"});
  }
  window.albumStream = Object.freeze({attach,movieBlob});
})();
