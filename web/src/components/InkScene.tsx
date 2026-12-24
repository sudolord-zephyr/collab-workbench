import React, { useEffect, useRef, useState } from 'react';
import { motionOn } from '../lib/flux';
import { createWash, type Frame, type Wash } from '../lib/wash';
import { Stirrer, initialAction } from '../lib/stir';
import still from '../assets/ink-marble.png';
import loop from '../assets/ink-eddy.mp4';

type Variant = 'cover' | 'banner' | 'cliff' | 'stage';
type Mode = 'still' | 'liquid' | 'film';

function framing(variant:Variant, w:number, h:number):Frame {
  if(variant==='banner') return {cx:w/h<2.4 ? .59 : .522,cy:.5,scale:w/h<2.4 ? .85 : .73};
  if(variant==='cliff') return {cx:.56,cy:.51,scale:1.15};
  if(variant==='stage') return {cx:w/h<.85 ? .55 : .5,cy:.5,scale:Math.max(1,Math.min(1.51,.78*h/w))};
  return innerWidth<=880 ? {cx:.54,cy:.39,scale:1.18} : {cx:w/h<1.32 ? .305 : .34,cy:.485,scale:1.02};
}

// Integrate in local time. Hiding, switching themes and leaving the page must
// never queue a backlog of simulation steps or a delayed release.
function animate(el:HTMLDivElement,variant:Variant,fallback:()=>void) {
  const surface=el.querySelector('canvas')!;
  const pen=new Stirrer();
  let ink:Wash;
  try { ink=createWash(surface); } catch { fallback();return; }
  const a=initialAction();
  const stage=variant==='stage', small=variant==='cliff'||variant==='banner';
  let view:Frame, frame=0, prev=0, alive=true, inside=true, paused=false;
  let width=0,height=0, density=1, slow=0;
  let held=false, queued=false, charge=0, pointer=-1, coast=0;
  let startX=0,startY=0,dragging=false,stationary=0;
  const active=()=>alive && inside && !document.hidden && !paused && width>0 && height>0;
  const size=()=>{
    width=el.clientWidth;
    height=el.clientHeight;
    if(!width||!height)return;
    view=framing(variant,width,height);
    const pixels=stage?2130000:small?680000:1420000;
    const factor=Math.min(devicePixelRatio||1,small?2:1.55,Math.sqrt(pixels/(width*height)),3200/Math.max(width,height))*density;
    try { ink.resize(width*factor,height*factor,view); }
    catch { alive=false; fallback(); return; }
    pen.reset();
  };
  const begin=()=>{
    if(!active()||held)return;
    // A press in the scene draws a vortex at the contact point. Keyboard
    // and toolbar feedback uses the composition centre.
    const r=el.getBoundingClientRect();
    a.cx=pointer<0 ? 0 : (startX-r.left-view.cx*r.width)*view.scale/r.height;
    a.cy=pointer<0 ? 0 : (view.cy*r.height-startY+r.top)*view.scale/r.height;
    held=true;queued=false;charge=stationary=0;
  };
  const release=()=>{
    if(!active()||queued||(!held && a.age<.55))return;
    held=false;queued=true;
  };
  const cancel=()=>{
    held=queued=dragging=false;pointer=-1;charge=stationary=coast=0;pen.reset();
  };
  const paint=(now:number)=>{
    frame=0;
    if(!active())return;
    frame=requestAnimationFrame(paint);
    const ms=prev?now-prev:1000/60;
    const idle=small && !held && !queued && coast<=0 && a.age>1.8;
    // The first frame has no previous timestamp, even when targeting 30 Hz.
    if(prev && ms<(idle?31:14))return;
    prev=now;
    const dt=a.dt=Math.min(.04,ms/1000);
    a.time+=dt;
    a.age+=dt;
    pen.apply(a);
    coast=a.touch!==0?1.85:Math.max(0,coast-dt);
    if(held && pointer>=0)stationary+=dt;
    // Leave a short slop window before committing a press to a squeeze.
    // Once a drag starts it stays local through pointer-up.
    if(queued || (held && (pointer<0 || stationary>.19))){
      charge=Math.min(.33,charge+dt);
      const u=Math.min(1,charge/(held ? .33 : .21));
      a.grip=u*u*(3-2*u);
      if(queued && charge>=.21){
        queued=false;charge=0;
        if(a.age>.58)a.age=0;
        a.grip=0;
      }
    }else a.grip*=Math.exp(-dt*22);
    const phase=queued||charge>0?'collect':a.touch!==0?'stir':a.age<1.4?'burst':coast>0?'wake':'flow';
    if(el.dataset.phase!==phase)el.dataset.phase=phase;
    ink.draw(a);
    // A sustained slow frame rate lowers the backing resolution, never the CSS size.
    if(ms>48 && ms<160 && document.hasFocus() && !idle)slow++; else slow=Math.max(0,slow-1);
    if(slow>24 && density>.63 && surface.width*surface.height>350000){density*=.78;slow=0;size();}
  };
  const sync=()=>{
    if(!active()){cancelAnimationFrame(frame);frame=prev=0;cancel();return;}
    if(!frame)frame=requestAnimationFrame(paint);
  };
  const resize=()=>{if(!paused)size();sync();};
  const contact=(e:PointerEvent)=>{
    if(!active()||!e.isPrimary||!(e.target instanceof Element))return false;
    if(pointer<0 && (!el.parentElement?.contains(e.target) ||
      e.target.closest('button,summary,input,a,textarea,form,select,dialog,[role=button],[contenteditable=true],.msg,.login-card,.hub-login-card,.chat-input-row'))){
      pen.reset();return false;
    }
    const r=el.getBoundingClientRect();
    const x=e.clientX-r.left,y=e.clientY-r.top;
    if(pointer===e.pointerId && !dragging && Math.hypot(e.clientX-startX,e.clientY-startY)>5){
      dragging=true;
      held=queued=false;charge=0;
    }
    if(!r.height||x<0||y<0||x>r.width||y>r.height){pen.reset();return false;}
    pen.move((x-view.cx*r.width)*view.scale/r.height,
             (view.cy*r.height-y)*view.scale/r.height,e.buttons===1);
    // Wake up a lower frame-rate banner on the next frame.
    if(e.type==='pointermove')coast=Math.max(.12,coast);
    return true;
  };
  const down=(e:PointerEvent)=>{
    if(e.button!==0||!contact(e))return;
    pointer=e.pointerId;startX=e.clientX;startY=e.clientY;dragging=false;
    begin();
  };
  const up=(e:PointerEvent)=>{
    if(pointer!==e.pointerId)return;
    contact(e);
    pointer=-1;
    if(!dragging){
      if(stationary>.19)release();
      else { held=false;pen.dab(); }
    }
    dragging=false;
    if(e.pointerType==='touch')pen.reset();
  };
  const leave=(e:PointerEvent)=>{if(!e.relatedTarget)pen.reset();};
  const pause=(e:Event)=>{paused=(e as CustomEvent<boolean>).detail;resize();};
  const lost=()=>{alive=false;sync();fallback();};
  const ro=new ResizeObserver(resize);
  const io=new IntersectionObserver(([entry])=>{inside=entry.isIntersecting;sync();});
  ro.observe(el);io.observe(el);
  const events=new AbortController();
  const options={signal:events.signal,passive:true};
  window.addEventListener('resize',resize,options);
  window.addEventListener('pointerdown',down,options);
  window.addEventListener('pointermove',contact,options);
  window.addEventListener('pointerup',up,options);
  window.addEventListener('pointerout',leave,options);
  window.addEventListener('pointercancel',cancel,options);
  window.addEventListener('blur',cancel,options);
  window.addEventListener('inkpress',begin,options);
  window.addEventListener('inkstrike',release,options);
  window.addEventListener('inkcancel',cancel,options);
  if(stage)window.addEventListener('inkpause',pause,options);
  document.addEventListener('visibilitychange',sync,options);
  surface.addEventListener('webglcontextlost',lost,options);
  resize();
  return ()=>{
    events.abort();ro.disconnect();io.disconnect();alive=false;
    cancelAnimationFrame(frame);ink.destroy();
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
