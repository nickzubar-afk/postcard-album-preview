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
    if(!decal.hidden)decal.style.transform=clip.style.transform;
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
      if(result.index>=47&&candidateCount<2)return;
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
    if(data.noInk){callbacks.noInk?.();return;}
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
    else result({match:localSticker?.(gray,w,h)||trackFrame(gray,w,h,performance.now()),w,h});
  }
function stickerReader(raw){
  const dv=new DataView(raw),entries=[],size=28,N=size*size;
  if(!raw.byteLength||raw.byteLength%806||raw.byteLength>200*806)throw Error('Invalid motifs');
  for(let off=0;off<raw.byteLength;off+=806){
    const id=dv.getUint16(off,true),[ratio,x,y,w,h]=Array.from({length:5},(_,i)=>dv.getFloat32(off+2+i*4,true));
    const a=Float32Array.from(new Uint8Array(raw,off+22,N)),mean=a.reduce((s,v)=>s+v,0)/N;
    const den=Math.sqrt(a.reduce((s,v)=>s+(v-mean)**2,0));
    if(id>=82||!(w>0&&h>0&&den>0))throw Error('Invalid template');
    for(let i=0;i<N;i++)a[i]=(a[i]-mean)/den;
    entries.push({id,ratio,x,y,w,h,a});
  }
  let prior=null,age=0;
  const values=new Float32Array(N);
  function read(g,W,H){
    const mx=W*.5,my=H*.5;
    function score(p,e){
      const [x,y,w,h,t]=p,c=Math.cos(t),s=Math.sin(t),a=w*1.14/size,b=h*1.14/size;
      let sum=0,sq=0,dot=0,j=0;
      for(let v=-13.5;v<14;v++){
        let u=x-13.5*a*c-v*b*s, y1=y-13.5*a*s+v*b*c;
        for(let l=0;l<size;l++,u+=a*c,y1+=a*s){
          const k=(u+.5)|0,r=(y1+.5)|0;
          const val=(k<0||r<0||k>=W||r>=H)?230:g[r*W+k];
          sum+=val;sq+=val*val;
          if(e)dot+=e.a[j++]*val;else values[j++]=val;
        }
      }
      const dev=Math.sqrt(Math.max(0,sq-sum*sum/N));
      return dev<185?0:e?dot/dev:1/dev;
    }
    function refine(r,steps){
      let {p,e}=r,sc=score(p,e);
      for(const dt of steps){
        const d=Math.max(p[2],p[3])*dt;
        for(let k=0;k<5;k++){
          let best=p;
          for(let sign of [-1,1]){
            const q=p.slice();q[k]+=sign*(k===4?dt*2:k>=2?d*1.65:d);
            if(q[2]<16||q[3]<16)continue;
            const val=score(q,e);if(val>sc){sc=val;best=q}
          }
          p=best;
        }
      }
      return {p,e,sc};
    }
    function quality(r){
      score(r.p);
      let a=0,b=0,c=0,d=0,f=0,n=0;
      for(let y=4;y<24;y++)for(let x=4;x<24;x++){
        const i=y*28+x,u=values[i],v=r.e.a[i];
        a+=u;b+=v;c+=u*v;d+=u*u;f+=v*v;n++;
      }
      return (c-a*b/n)/Math.sqrt(Math.max(.001,(d-a*a/n)*(f-b*b/n)));
    }
    function output(r){
      const [cx,cy,w,h,t]=r.p,{x,y,w:rw,h:rh,id}=r.e;
      const cos=Math.cos(t),sin=Math.sin(t);
      const corners=[[0,0],[1,0],[1,1],[0,1]].map(([i,j])=>{
        const a=((i-x)/rw-.5)*w,b=((j-y)/rh-.5)*h;
        return [cx+a*cos-b*sin,cy+a*sin+b*cos];
      });
      prior=r;
      return {index:47+id,corners,score:Math.round(r.sc*100)};
    }
    if(prior&&age++<7){
      const r=refine(prior,[.035,.018,.009,.004]);
      const [cx,cy,w,h]=r.p;
      if(r.sc>.89&&r.e.id!==55&&r.e.id!==56&&quality(r)>.65&&Math.abs(mx-cx)<w*.6&&Math.abs(my-cy)<h*.6)return output(r);
    }
    age=0;
    const w=W>>1,h=H>>1,used=new Uint8Array(w*h),queue=new Int32Array(w*h);
    const hist=new Int32Array(256);
    for(let i=0;i<g.length;i+=9)hist[g[i]]++;
    let paper=255,n=0;
    while(paper>0&&(n+=hist[paper])<g.length/90)paper--;
    const thresh=paper*.835;
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const i=y*2*W+x*2;
      used[y*w+x]=g[i]+g[i+1]+g[i+W]+g[i+W+1]<4*thresh?0:1;
    }
    const blobs=[],components=[];
    for(let i=0;i<used.length;i++){
      if(used[i])continue;
      let end=1;queue[0]=i;used[i]=1;
      let l=w,r=0,t=h,b=0;
      for(let j=0;j<end;j++){
        const v=queue[j],x=v%w,y=(v/w)|0;
        l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);
        for(let a=Math.max(0,y-1);a<=Math.min(h-1,y+1);a++)for(let k=a*w+Math.max(0,x-1),z=a*w+Math.min(w-1,x+1);k<=z;k++){
          if(!used[k]){used[k]=1;queue[end++]=k}
        }
      }
      if(end<3)continue;
      const ww=(r-l+1)*2,hh=(b-t+1)*2,cx=r+l+1,cy=t+b+1;
      const dist=Math.hypot((cx-mx),(cy-my));
      components.push({cx,cy,ww,hh,dist,pts:queue.slice(0,end)});
    }
    const tried=new Set();
    function collect(group){
      if(!group.length)return;
      const key=group.map(e=>e.pts[0]).join('-');if(tried.has(key))return;tried.add(key);
      const points=group.map(e=>e.pts);
      let left=W,right=0,top=H,bottom=0;
      for(const {cx,cy,ww,hh} of group){
        left=Math.min(left,cx-ww/2);right=Math.max(right,cx+ww/2);top=Math.min(top,cy-hh/2);bottom=Math.max(bottom,cy+hh/2);
      }
      const ww=right-left,hh=bottom-top;
      if(Math.max(ww,hh)<43||Math.min(ww,hh)<20||ww>.985*W||hh>.985*H||Math.abs(left+right-W)>1.16*ww||Math.abs(top+bottom-H)>1.16*hh)return;
      blobs.push(points);
    }
    for(const c of components)if(c.pts.length>42&&c.dist<.74*Math.max(c.ww,c.hh))collect([c]);
    components.sort((a,b)=>a.dist-b.dist);
    for(const d of [38,56,76,103,141,181])collect(components.filter(c=>c.dist<d));
    const ranks=new Map();
    for(const pts of blobs){
      for(const angle of [0,-.116,.116,-.232,.232,-.348,.348,-.464,.464]){
        const cos=Math.cos(angle),sin=Math.sin(angle);
        let x1=1e5,x2=-1e5,y1=1e5,y2=-1e5;
        for(const list of pts)for(let j=0;j<list.length;j++){
          const idx=list[j],x=idx%w*2+1,y=((idx/w)|0)*2+1,u=cos*x+sin*y,v=-sin*x+cos*y;
          x1=Math.min(u,x1);x2=Math.max(u,x2);y1=Math.min(v,y1);y2=Math.max(v,y2);
        }
        const ww=x2-x1+2,hh=y2-y1+2,cx=.5*((x1+x2)*cos-(y1+y2)*sin),cy=.5*((x1+x2)*sin+(y1+y2)*cos);
        {
          const p=[cx,cy,ww,hh,angle],norm=score(p);
          if(!norm)continue;
          for(const e of entries){
            if(Math.abs(Math.log(e.ratio*hh/ww))>.34)continue;
            let dot=0;
            for(let j=0;j<N;j++)dot+=e.a[j]*values[j];
            const sc=dot*norm;
            if(sc>.46&&sc>(ranks.get(e.id)?.sc||0))ranks.set(e.id,{p,e,sc});
          }
        }
      }
    }
    const top=[...ranks.values()].sort((a,b)=>b.sc-a.sc).slice(0,8).map(r=>refine(r,[.05,.03,.015,.008,.004])).sort((a,b)=>b.sc-a.sc);
    const hit=top[0];prior=null;
    if(hit&&(hit.sc>.86&&quality(hit)>.65||hit.sc>.755&&quality(hit)>.77)&&(!top[1]||hit.sc>top[1].sc+.004))return output(hit);
    return null;
  }
  return read;
}

const decal=document.getElementById("decal");
  let stickerRun=null;
  function clearSticker(){
    const a=stickerRun;if(!a)return;
    cancelAnimationFrame(a.raf);
    a.img.onload=a.img.onerror=null;
    a.img.removeAttribute('src');URL.revokeObjectURL(a.url);
    decal.replaceChildren();decal.hidden=true;stickerRun=null;
  }
  async function showSticker(index,packet){
    clearSticker();
    if(stopped||visible!==index)return;
    const mode=packet[0],seed=packet[1],id=index-47;
    const url=URL.createObjectURL(new Blob([packet.subarray(2)],{type:"image/webp"}));
    const a=stickerRun={url,img:new Image(),raf:0};
    const img=a.img;
    img.src=url;
    try{await img.decode()}catch(err){if(stickerRun===a){clearSticker();throw err}return}
    if(stickerRun!==a||visible!==index||stopped)return;
    const animated=mode===6;
    const fx=document.createElement('canvas'),paperLayer=document.createElement('canvas');
    const W=img.naturalWidth,H=img.naturalHeight,d=Math.max(W,H),space=Math.ceil(d*.64);
    fx.width=W+space*2;fx.height=H+space*2;
    paperLayer.width=W;paperLayer.height=H;
    const mask=paperLayer.getContext('2d');
    mask.drawImage(img,0,0);
    mask.globalCompositeOperation="source-in";mask.fillStyle="#fff";mask.fillRect(0,0,W,H);
    Object.assign(fx.style,{position:'absolute',left:-100*space/W+'%',top:-100*space/H+'%',width:100*fx.width/W+'%',height:100*fx.height/H+'%'});
    Object.assign(img.style,{position:'absolute',left:'0',top:'0',width:'100%',height:'100%',transformOrigin:'50% 86%'});
    Object.assign(paperLayer.style,{position:'absolute',left:'0',top:'0',width:'100%',height:'100%'});
    decal.replaceChildren(paperLayer,img,fx);decal.dataset.sticker=String(id);decal.hidden=false;
    decal.style.transform=clip.style.transform;
    const c=fx.getContext('2d'),tau=Math.PI*2;
    const heart=new Path2D("M0 .89 C-.12 .77 -1 .17 -1 -.31 C-1 -.93 -.35 -1.14 0 -.58 C.35 -1.14 1 -.93 1 -.31 C1 .17 .12 .77 0 .89Z");
    const star=new Path2D("M0 -1.25 Q.1 -.13 .93 0 Q.14 .13 0 1.25 Q-.14 .13 -.93 0 Q-.12 -.14 0 -1.25Z");
    const petal=new Path2D("M0 0 C-.76 -.64 -.29 -1.27 0 -1.04 C.32 -1.28 .74 -.64 0 0Z");
    const colors=["#e8425d","#ff887d","#f998ab","#ffba41","#fdde72"];
    let start=0,last=-100;
    const cycle=3100+(seed%7)*130,side=seed%2?1:-1;
    function glyph(kind,x,y,r,turn,col,alpha){
      c.save();c.translate(x,y);c.rotate(turn);c.scale(r,r);
      c.fillStyle=col;c.lineWidth=.14;c.lineJoin="round";c.strokeStyle="rgba(255,255,255,.92)";c.globalAlpha=alpha;
      if(kind===2){
        for(let l=0;l<5;l++){c.rotate(tau/5);c.stroke(petal);c.fill(petal)}
        c.fillStyle="#ffbf35";c.beginPath();c.arc(0,0,.26,0,tau);c.fill();
      }else{
        const path=kind===1?star:heart;c.stroke(path);c.fill(path);
      }
      c.restore();
    }
    function step(now){
      if(a!==stickerRun||stopped)return;
      a.raf=requestAnimationFrame(step);
      if(now-last<30)return;
      last=now;if(!start)start=now;
      const t=((now-start)/cycle)%1, s=Math.sin(tau*t),lift=Math.sin(Math.PI*t)**2;
      const hop=(t,b,len)=>t>b&&t<b+len?4*(t-b)*(b+len-t)/(len*len):0;
      const bounce=hop(t,.055,.25)+.58*hop(t,.305,.185)+.16*hop(t,.49,.09);
      const air=mode===1||mode===5?bounce:lift;
      const deg=side*[4.6,6,3.8,5,4.2,6,0][mode]*s*(mode===1?bounce:lift);
      if(!animated){
        const y=air*([.061,.14,.08,.065,.045,.112][mode])*d;
        img.style.transform="translate("+side*s*lift*2.7+"%,"+(-100*y/H)+"%) rotate("+deg+"deg)";
        img.style.filter="drop-shadow(0 "+(air*3.2)+"px "+(air*2)+"px rgba(48,24,11,"+(.22*air)+"))";
      }
      c.clearRect(0,0,fx.width,fx.height);
      c.save();c.translate(space,space);
      const count=animated?4:mode===2?10:7;
      for(let j=0;j<count;j++){
        const f=(t-j*.056-.044)/.57;
        if(f<=0||f>=1)continue;
        const sign=(j%2?1:-1)*side;
        const fade=Math.sin(Math.PI*f)**.7;
        const kind=(mode===2||mode===5)?(j%3===0?1:2):mode===3||animated||j%3===2?1:0;
        const col=kind===1?colors[3+j%2]:colors[(j+seed)%3];
        const radius=d*(.041+.015*((seed+j*11)%3))*fade;
        let x=W*.5+sign*W*(.24+.26*f+.066*Math.sin(tau*f+j));
        let y=H*(.24+.09*(j%3))-d*(.66*f-.065*Math.sin(tau*f+seed));
        if(mode===2||mode===5){
          x=W*.5+sign*(W*.46+d*.11*Math.sin(f*5+j));
          y=H*(1.15*f-.16);
        }else if(mode===3){
          const angle=tau*(f*.8+j/count);
          x=W*.5+Math.cos(angle)*W*.59;y=H*.49+Math.sin(angle)*H*.57;
        }else if(mode===4){
          x=W*.5+sign*(.09*d+.48*W*f);y=H*.08-d*.39*Math.sin(f*2.22);
        }
        glyph(kind,x,y,radius,sign*(kind===2?3*f:.38*Math.cos(4*f+j)),col,fade);
      }
      c.restore();
    }
    a.raf=requestAnimationFrame(step);
  }

  let localSticker=null;
  function enableStickers(bytes){
    if(stopped)return;
    const raw=bytes.slice(0);
    if(worker)worker.postMessage({ink:raw},[raw]);
    else localSticker=stickerReader(raw);
  }
  function workerMain(){
    const vision=albumPhotoVision(); let track,stickers=null;
    self.onmessage=({data})=>{
      try{
        if(data.models){const models=vision.unpack(data.models);if(models.length!==data.count)throw Error();track=vision.tracker(models);self.postMessage({ready:true});return;}
        if(data.ink){
          try { stickers=stickerReader(data.ink) } catch { self.postMessage({noInk:true}) }
          return;
        }
        const g=new Uint8Array(data.gray);
        const match=stickers?.(g,data.w,data.h)||track(g,data.w,data.h,performance.now());
        self.postMessage({match,w:data.w,h:data.h});
      }catch{self.postMessage({failure:true});}
    };
  }
  function configure(buffer,count){
    if(stopped)return;
    const raw=buffer instanceof ArrayBuffer?buffer: buffer?.buffer || buffer;
    if(!raw.byteLength)throw Error("Empty photo model");
    try{
      const text=albumPhotoVision.toString()+"\n"+stickerReader.toString()+"\n("+workerMain.toString()+")()";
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
    clearSticker();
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
    localSticker=null;clearClip();for(const track of stream?.getTracks()||[])track.stop();live.pause();live.srcObject=null;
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
  window.albumCamera=Object.freeze({start,enableStickers,showSticker,prepareClip,showClip,hideClip,setSound,togglePlayback,setScrubbing,clearClip,stop});
})();
