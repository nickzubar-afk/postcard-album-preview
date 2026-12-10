(() => {
  "use strict";
  const live=document.getElementById("live"), clip=document.getElementById("clip");
  const canvas=document.createElement("canvas");
  const ctx=canvas.getContext("2d",{alpha:false,willReadFrequently:true});
  let callbacks, stream, worker, workerUrl, timer, running=false, busy=false, stopped=false;
  let trackFrame, visible=-1, loaded=-1, requested=-1, lastSeen=0, lastCorners, lastSize;
  let candidate=-1, candidateCount=0, openingTimer=0;
  let scrubbing=false, userPaused=false;
  let gestureClip=-1, gestureRewound=false;
  const planeSize=160;
  // Solve the rectangle-to-quadrilateral homography and pass it to the native
  // video layer. No decoding, texture upload, or per-video-frame JS rendering.
  function place(corners,w,h) {
    const scale=Math.max(innerWidth/w,innerHeight/h);
    const left=(innerWidth-w*scale)*.5, top=(innerHeight-h*scale)*.5;
    const q=corners.map(([x,y])=>[left+x*scale,top+y*scale]);
    const [[x0,y0],[x1,y1],[x2,y2],[x3,y3]]=q;
    const dx1=x1-x2,dx2=x3-x2,dx3=x0-x1+x2-x3;
    const dy1=y1-y2,dy2=y3-y2,dy3=y0-y1+y2-y3;
    const determinant=dx1*dy2-dx2*dy1;
    if(!Number.isFinite(determinant)||Math.abs(determinant)<1e-5)return;
    const g=(dx3*dy2-dx2*dy3)/determinant, h1=(dx1*dy3-dx3*dy1)/determinant;
    const m=[(x1-x0+g*x1)/planeSize,(y1-y0+g*y1)/planeSize,0,g/planeSize,
      (x3-x0+h1*x3)/planeSize,(y3-y0+h1*y3)/planeSize,0,h1/planeSize,
      0,0,1,0,x0,y0,0,1];
    clip.style.transform="matrix3d("+m.join(",")+")";
  }

  let shown=null,raf=0,paintAt=0,videoTick=0,hold=null;
  function move(t){
    raf=0;
    if(stopped||visible<0||!lastCorners||!lastSize)return;
    const dt=Math.max(5,Math.min(64,t-paintAt));paintAt=t;
    const d=Math.max(...lastCorners.map(([x,y],i)=>Math.hypot(x-shown[i][0],y-shown[i][1])));
    const mix=1-Math.exp(-dt/(d>8?14:d>2?28:44));
    shown=shown.map(([x,y],i)=>[x+mix*(lastCorners[i][0]-x),y+mix*(lastCorners[i][1]-y)]);
    place(shown,...lastSize);
    if(d>.12)raf=requestAnimationFrame(move);
  }
  function stabilize(q,w,h,now){
    if(!lastCorners||lastSize?.[0]!==w||lastSize?.[1]!==h){
      hold=null;lastCorners=shown=q;lastSize=[w,h];paintAt=now;place(q,w,h);return true;
    }
    const delta=q.map(([x,y],i)=>[x-lastCorners[i][0],y-lastCorners[i][1]]);
    const dx=delta.reduce((s,p)=>s+p[0],0)/4,dy=delta.reduce((s,p)=>s+p[1],0)/4;
    const dist=Math.hypot(dx,dy),warp=Math.max(...delta.map(([x,y])=>Math.hypot(x-dx,y-dy)));
    const span=Math.max(40,Math.hypot(q[2][0]-q[0][0],q[2][1]-q[0][1]));
    if((warp>span*.115||dist>span*.30)&&(!hold||q.some(([x,y],i)=>Math.hypot(x-hold[i][0],y-hold[i][1])>span*.09))){
      hold=q;return false;
    }
    hold=null;
    const dt=Math.max(10,Math.min(120,now-lastSeen));
    const translation=dist<.38?0:1-Math.exp(-dt/(dist>4?9:dist>1.4?27:85));
    const shape=1-Math.exp(-dt/(warp>6?85:140));
    lastCorners=lastCorners.map(([x,y],i)=>[x+translation*dx+shape*(delta[i][0]-dx),y+translation*dy+shape*(delta[i][1]-dy)]);
    if(!raf)raf=requestAnimationFrame(move);
    return true;
  }

  // A brief loss of detail or a stronger match across the fold must not change the story.
  let lastId=-1, since=0, sampleAt=0;
  function underAim(q,w,h,k) {
    const cx=q.reduce((a,p)=>a+p[0],0)/4,cy=q.reduce((a,p)=>a+p[1],0)/4;
    const X=cx+(w/2-cx)/k,Y=cy+(h/2-cy)/k;
    return q.every(([x,y],i)=>{const [a,b]=q[(i+1)%4];return (a-x)*(Y-y)-(b-y)*(X-x)>=0;});
  }
  function release(){
    if(visible<0)return;
    const old=visible;visible=-1;lastCorners=null;hold=null;
    cancelAnimationFrame(raf);raf=0;callbacks.lost(old);
  }
  function accept(result,w,h) {
    if(stopped)return;
    const now=performance.now();
    // A thumb can tilt the phone off the print. Keep this clip selected until
    // release, but follow its corners while it is still visible.
    if(scrubbing && visible>=0){
      if(result?.index===visible)stabilize(result.corners,w,h,now);
      lastSeen=now;candidate=-1;return;
    }
    const returning=result&&result.index===lastId;
    const switching=lastId>=0&&!returning;
    if(!result||!underAim(result.corners,w,h,returning?1.24:switching ? .76 : 1)){
      if(now-sampleAt>105)candidate=-1;
      if(now-lastSeen>320)release();
      return;
    }
    if(result.index!==visible){
      if(candidate!==result.index||now-sampleAt>245){
        candidate=result.index;since=now;candidateCount=0;
      }
      sampleAt=now;candidateCount++;
      if(switching){
        if(now-lastSeen>195)release();
        if(candidateCount<3||now-since<420)return;
      }
      release();
      visible=lastId=result.index;lastCorners=null;candidate=-1;
      stabilize(result.corners,w,h,now);lastSeen=now;
      callbacks.found(visible);return;
    }
    candidate=-1;
    if(stabilize(result.corners,w,h,now))lastSeen=now;
  }

  function schedule(delay) { clearTimeout(timer); if(!stopped)timer=setTimeout(scan,delay); }
  function result(data) {
    busy=false;
    if(stopped)return;
    if(data.failure){stopWithError(Error("Photo recognition failed"));return;}
    if(data.ready){callbacks.ready();schedule(0);return;}
    accept(data.match,data.w,data.h);
    // Known landmarks are inexpensive to follow. Descriptor search runs less
    // often and never uses the video's native presentation clock.
    if(data.match && live.requestVideoFrameCallback)videoTick=live.requestVideoFrameCallback(scan);
    else schedule(data.match?26:48);
  }
  function scan() {
    if(stopped||busy)return;
    if(live.readyState<2||!live.videoWidth||!live.videoHeight){schedule(60);return;}
    const down=Math.min(1,440/Math.max(live.videoWidth,live.videoHeight));
    const w=Math.max(1,Math.round(live.videoWidth*down)), h=Math.max(1,Math.round(live.videoHeight*down));
    if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;}
    let rgba;
    try{ctx.drawImage(live,0,0,w,h);rgba=ctx.getImageData(0,0,w,h).data;}catch{schedule(200);return;}
    const gray=new Uint8Array(w*h);
    for(let i=0,k=0;i<gray.length;i++,k+=4)gray[i]=(77*rgba[k]+150*rgba[k+1]+29*rgba[k+2])>>>8;
    busy=true;
    if(worker)worker.postMessage({gray:gray.buffer,w,h},[gray.buffer]);
    else result({match:trackFrame(gray,w,h,performance.now()),w,h});
  }
  function workerMain(){
    const vision=albumPhotoVision(); let track;
    self.onmessage=({data})=>{
      try{
        if(data.models){const models=vision.unpack(data.models);if(models.length!==data.count)throw Error();track=vision.tracker(models);self.postMessage({ready:true});return;}
        const match=track(new Uint8Array(data.gray),data.w,data.h,performance.now());
        self.postMessage({match,w:data.w,h:data.h});
      }catch{self.postMessage({failure:true});}
    };
  }
  function configure(buffer,count){
    if(stopped)return;
    const raw=buffer instanceof ArrayBuffer?buffer: buffer?.buffer || buffer;
    if(!raw.byteLength)throw Error("Empty photo model");
    try{
      const text=albumPhotoVision.toString()+"\n("+workerMain.toString()+")()";
      workerUrl=URL.createObjectURL(new Blob([text],{type:"text/javascript"}));
      worker=new Worker(workerUrl);
      worker.onmessage=event=>result(event.data);
      worker.onerror=()=>stopWithError(Error("Recognition worker unavailable"));
    }catch{worker=null;}
    if(worker){
      // The buffer was decrypted in the parent realm. A structured clone + transfer
      // transfers its ownership directly to the local worker.
      worker.postMessage({models:raw,count},[raw]);
    }else{
      const engine=albumPhotoVision(),models=engine.unpack(raw);
      if(models.length!==count)throw Error("Photo count mismatch");
      trackFrame=engine.tracker(models);
      result({ready:true});
    }
  }
  function setScrubbing(index,active){
    if(loaded!==index)return;
    scrubbing=active;
    if(!active && visible===index)lastSeen=performance.now();
  }
  function clearClip(){
    scrubbing=false;userPaused=false;
    clearTimeout(openingTimer);openingTimer=0;gestureClip=-1;gestureRewound=false;
    requested=loaded=-1; clip.classList.remove("shown");clip.muted=true;clip.pause();
    if(clip.hasAttribute("src")){clip.removeAttribute("src");clip.load();}
  }
  let audible=false;
  function prepareClip(index,wantsSound){clearClip();if(stopped)throw Error("Camera stopped");loaded=index;audible=!!wantsSound;clip.muted=!audible;return clip;}
  function playRequested(index){
    if(stopped||loaded!==index||visible!==index||requested!==index)return;
    if(userPaused)return;
    const src=clip.src;
    clip.play().catch(e=>{
      if(stopped||requested!==index||clip.src!==src||e.name==="AbortError")return;
      if(!clip.muted && e.name==="NotAllowedError"){
        clip.muted=true;audible=false;callbacks.soundBlocked(index);
        clip.play().catch(err=>{if(!stopped&&loaded===index&&requested===index&&clip.src===src&&err.name!=="AbortError")callbacks.playError();});
      }else callbacks.playError();
    });
  }
  function showReady(){
    // Seeking can leave the previous frame on the native compositor.
    if(stopped||loaded<0||loaded!==requested||visible!==loaded||clip.readyState<2||clip.seeking)return;
    if(clip.classList.contains("shown")){
      if(!openingTimer && clip.paused && !clip.ended && !userPaused)playRequested(loaded);
      return;
    }
    // Safari can require play() to decode its first frame. Stop the clock before
    // revealing that frame, including when a busy main thread handled it late.
    const fromGesture=gestureClip===loaded;
    if(!fromGesture)clip.pause();
    if(clip.currentTime>.02 && (!fromGesture || !gestureRewound)){
      if(fromGesture)gestureRewound=true;
      clip.currentTime=0;return;
    }
    clip.classList.add("shown");
    // Keep the already authorized playback running when sound or play was
    // requested by the user while the first frame was still arriving.
    if(fromGesture)return;
    const index=loaded;
    openingTimer=setTimeout(()=>{
      openingTimer=0;playRequested(index);
    },matchMedia("(prefers-reduced-motion:reduce)").matches?16:45);
  }
  function startFromGesture(index){
    clearTimeout(openingTimer);openingTimer=0;
    gestureClip=index;gestureRewound=false;
    // iOS needs the actual play() call within the original tap handler.
    playRequested(index);
  }
  function showClip(index,fromGesture=false){
    if(stopped||index!==loaded||index!==visible)return;
    requested=index;clip.muted=!audible;
    if(fromGesture){startFromGesture(index);showReady();return;}
    if(clip.readyState<2){playRequested(index);return;}
    showReady();
  }
  function togglePlayback(index){
    if(index!==visible||index!==loaded||requested!==index)return;
    clearTimeout(openingTimer);openingTimer=0;
    if(clip.paused||clip.ended){
      userPaused=false;
      if(clip.ended)clip.currentTime=0;
      startFromGesture(index);
    }else{
      userPaused=true;
      clip.pause();
    }
  }
  function hideClip(index){
    userPaused=false;
    if(requested!==index)return;
    clearTimeout(openingTimer);openingTimer=0;gestureClip=-1;gestureRewound=false;
    requested=-1;clip.classList.remove("shown");clip.muted=true;clip.pause();
    // This is only called for a confirmed loss, after the tracking grace period.
    // Reacquiring the same printed photo should animate its opening frame again.
    if(clip.readyState>=1 && clip.currentTime>0)clip.currentTime=0;
  }
  window.addEventListener("click",()=>{
    if(!stopped && visible>=0 && requested===visible)callbacks?.photoTap?.(visible);
  });
  function setSound(index,enabled){
    if(index!==visible||index!==loaded||requested!==index)return false;
    audible=enabled;clip.muted=!enabled;
    if(enabled)startFromGesture(index);
    return !clip.muted;
  }
  function stop(){
    if(stopped)return;stopped=true;
    clearTimeout(timer);cancelAnimationFrame(raf);if(videoTick)live.cancelVideoFrameCallback?.(videoTick);
    worker?.terminate();worker=null;if(workerUrl)URL.revokeObjectURL(workerUrl);
    clearClip();for(const track of stream?.getTracks()||[])track.stop();live.pause();live.srcObject=null;
    stream=null;trackFrame=null;lastCorners=null;canvas.width=canvas.height=1;
  }
  function stopWithError(error){if(!stopped){stop();callbacks?.error(error);}}
  function start(streamPromise,featureBytesPromise,count,hooks){
    if(stopped||running||window.parent===window)return;
    running=true;callbacks=hooks;
    let firstPreview=false;
    function preview(){
      if(!stopped&&!firstPreview&&live.videoWidth){
        firstPreview=true;callbacks.preview?.();
      }
    }
    live.addEventListener("playing",preview,{once:true});
    const native=Promise.resolve(streamPromise).then(async next=>{
      if(stopped){for(const track of next.getTracks())track.stop();return;}
      stream=next;live.srcObject=stream;
      await live.play();
      if(live.requestVideoFrameCallback)live.requestVideoFrameCallback(preview);
      else preview();
    });
    Promise.all([native,Promise.resolve(featureBytesPromise)]).then(([,buffer])=>{
      if(!stopped)configure(buffer,count);
    }).catch(stopWithError);
  }
  for(const event of ["loadeddata","seeked","playing"])clip.addEventListener(event,showReady);
  window.addEventListener("resize",()=>{if(shown&&lastSize)place(shown,...lastSize);});
  window.addEventListener("pagehide",stop,{once:true});
  window.albumCamera=Object.freeze({start,prepareClip,showClip,hideClip,setSound,togglePlayback,setScrubbing,clearClip,stop});
})();
