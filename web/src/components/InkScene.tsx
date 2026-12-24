import React, { useEffect, useRef, useState } from 'react';
import { motionOn } from '../lib/flux';
import { createFluid, type Fluid } from '../vendor/fluids/fluid.js';
import noise from '../vendor/fluids/LDR_LLL1_0.png';
import still from '../assets/ink-marble.png';
import loop from '../assets/ink-eddy.mp4';

type Variant = 'cover' | 'banner' | 'cliff';
type Mode = 'still' | 'liquid' | 'film';
type LivelyHost = Window & { livelyAudioListener?: (spectrum: ArrayLike<number>) => void };

// The original simulation owns only its canvas. The workbench owns layout,
// focus, visibility and input routing so typing never triggers the wallpaper.
function animate(el:HTMLDivElement,variant:Variant,fallback:()=>void) {
  const canvas=el.querySelector('canvas')!;
  const host=window as LivelyHost;
  let fluid: Fluid | undefined;
  let frame=0,prev=0,life=0;
  let alive=true,inside=true;
  const active=()=>alive && inside && !document.hidden && !!fluid && el.clientWidth>0 && el.clientHeight>0;
  const stop=()=>{
    cancelAnimationFrame(frame);
    frame=prev=0;
    fluid?.end();
  };
  const lost=()=>{
    if(!alive)return;
    alive=false;stop();fallback();
  };
  function paint(now:number){
    frame=0;
    if(!active())return;
    const dt=prev ? Math.min(.016666,(now-prev)/1000) : .016666;
    prev=now;
    try { fluid!.draw(dt); } catch { lost();return; }
    // With randomSplats off the original dye fades to black. Let the GPU
    // sleep once that happens. A new pointer, splat or resize wakes it.
    life-=dt;
    if(life>0)frame=requestAnimationFrame(paint);
    else {prev=0;el.dataset.phase='idle';}
  }
  function wake(phase:string){
    if(!active())return;
    life=10;
    if(el.dataset.phase!==phase)el.dataset.phase=phase;
    if(!frame)frame=requestAnimationFrame(paint);
  }
  const resize=()=>{
    const w=el.clientWidth,h=el.clientHeight;
    if(!alive||!inside||document.hidden||!w||!h){stop();return;}
    const dpr=Math.min(devicePixelRatio||1,4096/Math.max(w,h),Math.sqrt(5200000/(w*h)));
    const width=Math.max(2,Math.floor(w*dpr)),height=Math.max(2,Math.floor(h*dpr));
    if(!fluid||canvas.width!==width||canvas.height!==height){
      canvas.width=width;canvas.height=height;
      try {
        if(!fluid)fluid=createFluid(canvas,noise,variant==='cover'?1024:512);
        else {fluid.end();fluid.resize();}
      }catch{lost();return;}
    }
    wake('flow');
  };
  const contact=(e:PointerEvent)=>{
    if(!active()||!(e.target instanceof Element))return;
    const id=e.pointerType==='mouse'?-1:e.pointerId;
    if(!el.parentElement?.contains(e.target)||
      e.target.closest('button,summary,input,a,textarea,form,select,dialog,[role=button],[contenteditable=true],.msg,.login-card,.hub-login-card,.chat-input-row')){
      fluid!.end(id);return;
    }
    const r=el.getBoundingClientRect();
    const x=e.clientX-r.left,y=e.clientY-r.top;
    if(!r.height||!r.width||x<0||y<0||x>r.width||y>r.height){fluid!.end(id);return;}
    fluid!.move(id,Math.floor(x*canvas.width/r.width),Math.floor(y*canvas.height/r.height));
    wake('stir');
  };
  const up=(e:PointerEvent)=>fluid?.end(e.pointerType==='mouse'?-1:e.pointerId);
  const clear=()=>fluid?.end();
  const leave=(e:PointerEvent)=>{if(!e.relatedTarget)clear();};
  const strike=()=>{
    if(!active())return;
    fluid!.splashes();wake('burst');
  };
  // Only use spectrum values supplied by Lively. No microphone or desktop capture.
  const audio=(spectrum:ArrayLike<number>)=>{
    if(active()&&spectrum?.length>=41&&fluid!.audio(spectrum))wake('audio');
  };
  if(!host.livelyAudioListener)host.livelyAudioListener=audio;
  const ro=new ResizeObserver(resize);
  const io=new IntersectionObserver(([entry])=>{inside=entry.isIntersecting;resize();});
  ro.observe(el);io.observe(el);
  const events=new AbortController();
  const options={signal:events.signal,passive:true};
  window.addEventListener('resize',resize,options);
  window.addEventListener('pointerdown',contact,options);
  window.addEventListener('pointermove',contact,options);
  window.addEventListener('pointerup',up,options);
  window.addEventListener('pointerout',leave,options);
  window.addEventListener('pointercancel',up,options);
  window.addEventListener('blur',clear,options);
  window.addEventListener('inkstrike',strike,options);
  document.addEventListener('visibilitychange',resize,options);
  canvas.addEventListener('webglcontextlost',lost,options);
  resize();
  return ()=>{
    events.abort();ro.disconnect();io.disconnect();alive=false;stop();
    if(host.livelyAudioListener===audio)delete host.livelyAudioListener;
    fluid?.destroy();
    delete el.dataset.phase;
  };
}

export const InkScene = React.memo(function InkScene({variant}:{variant:Variant}) {
  const ref=useRef<HTMLDivElement>(null);
  const [mode,setMode]=useState<Mode>(()=>motionOn()?'liquid':'still');
  useEffect(()=>{
    const sync=()=>setMode(motionOn()?'liquid':'still');
    window.addEventListener('fluxchange',sync);
    return ()=>window.removeEventListener('fluxchange',sync);
  },[]);
  useEffect(()=>{
    if(!ref.current||mode==='still')return;
    if(mode==='liquid')return animate(ref.current,variant,()=>setMode(motionOn()?'film':'still'));
    const video=ref.current.querySelector('video')!;
    let visible=true;
    const sync=()=>{
      if(document.hidden||!visible) video.pause();
      else void video.play().catch(err=>{if(err.name!=='AbortError')setMode('still');});
    };
    const observer=new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;sync();});
    document.addEventListener('visibilitychange',sync);
    observer.observe(video);
    return ()=>{observer.disconnect();document.removeEventListener('visibilitychange',sync);video.pause();};
  },[variant,mode]);
  return <div ref={ref} aria-hidden="true" data-mode={mode} className={'ink-scene orbit-sky ink-'+variant}>
    {mode==='still'?<img src={still} alt="" draggable={false} decoding="async"/>:
      mode==='film'?<video src={loop} poster={still} muted loop playsInline disablePictureInPicture onError={()=>setMode('still')}/>:
      <canvas/>}
  </div>;
});
