import { InkScene } from './InkScene';
import { useInk } from '../lib/appearance';
import React from 'react';

// A procedural landscape. Render once per aspect ratio, never in the pointer/typing loop.
function paint(canvas: HTMLCanvasElement, wide: boolean) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = wide ? 1800 : 1280, h = wide ? 360 : 1080;
  canvas.width = w;
  canvas.height = h;
  const tau = 2 * Math.PI;
  let seed = 75267;
  const rand = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  const cx = wide ? 879 : 585, cy = wide ? 174 : 450, r = wide ? 108 : 225, horizon = wide ? 305 : 803;
  const stops = (g: CanvasGradient, colors: string[]) => {
    colors.forEach((v,i) => g.addColorStop(i/(colors.length-1),v));
    return g;
  };
  function dot(x:number,y:number,size:number,color:string|CanvasGradient) {
    ctx!.fillStyle = color;
    ctx!.beginPath(); ctx!.arc(x,y,size,0,tau); ctx!.fill();
  }
  function aura(x:number,y:number,size:number,color:string) {
    dot(x,y,size,stops(ctx!.createRadialGradient(x,y,0,x,y,size),[color+'b0',color+'3a',color+'00']));
  }
  const horizonFill = ctx.createLinearGradient(0,0,0,horizon);
  [[0,'#04071d'],[.39,'#14133f'],[.75,'#3c2889'],[.91,'#9462ed'],[1,'#ffd0f3']].forEach(([k,v])=>horizonFill.addColorStop(+k,String(v)));
  ctx.fillStyle=horizonFill; ctx.fillRect(0,0,w,h);
  ctx.globalCompositeOperation='screen';
  aura(cx-r*.84,cy+r*.53,r*2.24,'#144de4');
  aura(cx+r*.9,cy-r*.55,r*1.7,'#ad16ca');
  for (let i=0;i<180;i++) {
    const x=rand()*w, y=cy-(x-cx)*.28 + (rand()-.5)*r*1.48;
    ctx.globalAlpha=rand()*.15;
    aura(x,y,15+rand()*r*.95,x<cx?'#027bdc':'#b24cce');
  }
  ctx.globalAlpha=1;
  for (let i=0;i<(wide?1100:2400);i++) {
    const x=rand()*w,y=rand()*horizon,v=rand()**7;
    ctx.globalAlpha=.16+.84*rand();
    dot(x,y,.42+v*1.1,i%4?'#cee8ff':'#ffbafd');
    if (v>.935) {
      aura(x,y,13,'#6993ff');
      ctx.fillStyle='#ffffffce';
      ctx.fillRect(x-5,y-.4,10,.8); ctx.fillRect(x-.4,y-7,.8,14);
    }
  }
  ctx.globalAlpha=1;
  // Two bending curtains of light, drawn as fine strands.
  for(let i=0;i<102;i++){
    const v=i/102, a=r*(.75+v*.85);
    ctx.strokeStyle=stops(ctx.createLinearGradient(0,0,w,0),['#00faff05','#1aafff33','#a962ff11','#ff68ec45','#5d6bff04']);
    ctx.lineWidth=.45+rand()*1.5;
    ctx.beginPath(); ctx.moveTo(-15,cy-a*.9);
    ctx.bezierCurveTo(cx-r*2.2,cy+a*.18,cx+r*.2,cy+a*1.97,w+30,cy-a*.55+v*r);
    ctx.stroke();
  }
  ctx.globalCompositeOperation='source-over';

  // Saturn's disc. The far arcs are occluded by the sphere.
  function rings(front:boolean){
    ctx!.save(); ctx!.translate(cx,cy); ctx!.rotate(-.32);
    const colors=['#54baff','#88fdff','#ffffff','#8272ff','#e933ff','#ffe3fa','#ff87a4'];
    ctx!.globalCompositeOperation='screen';
    for(let i=0;i<123;i++){
      const t=i/122, size=r*(1.18+t*1.13);
      const bright=(i===12||i===49||i===97||i===116);
      if(!bright && ((i>54&&i<67)||(i>99 && i<112))) continue;
      ctx!.globalAlpha=bright ? .95 : .05+rand()**4*.52;
      ctx!.lineWidth=bright?1.9:.4+rand()*1.45;
      ctx!.strokeStyle=stops(ctx!.createLinearGradient(-size,0,size,0),colors);
      ctx!.beginPath();ctx!.ellipse(0,0,size,size*.15,0,front?0:Math.PI,front?Math.PI:tau);
      ctx!.stroke();
    }
    ctx!.restore();
  }
  function moon(x:number,y:number,size:number){
    const c=ctx!;
    c.save(); c.translate(x,y); c.scale(size,size);
    const base=c.createRadialGradient(.27,.42,.08,0,0,1);
    [ [0,'#060621'],[.52,'#111033'],[.77,'#23205b'],[.91,'#41309b'],[.97,'#965aff'],[1,'#ffe8ff'] ].forEach(([k,v])=>base.addColorStop(+k,String(v)));
    dot(0,0,1,base);
    c.beginPath();c.arc(0,0,1,0,tau);c.clip();
    c.globalCompositeOperation='screen';
    aura(-.92,-.5,.98,'#079fff');aura(.87,-.6,.74,'#ff3db3');
    c.rotate(-.32);
    for(let i=0;i<320;i++){
      const y=rand()*2-1, s=Math.sqrt(1-y*y);
      c.globalAlpha=rand()**4*.12;
      c.strokeStyle=i%2?'#61baff':'#a572ff'; c.lineWidth=rand()*.025;
      c.beginPath();c.moveTo(-s,y);c.quadraticCurveTo(-.28,y+.25*s,s,y);c.stroke();
    }
    c.globalAlpha=1;
    const edge=c.createRadialGradient(.02,.045,.86,.02,.045,1.055);
    c.fillStyle=stops(edge,['#08082000','#8c73fa30','#ffecff']);
    c.fillRect(-1,-1,2,2);
    c.restore();
  }
  moon(cx-r*1.92,cy-r*1.02,r*.116);
  moon(cx+r*1.53,cy+r*.46,r*.065);
  rings(false);moon(cx,cy,r);rings(true);
  ctx.globalCompositeOperation='screen';
  for(const k of [-1,1]){
    const x=cx+k*r*.979, y=cy-k*r*.084;
    aura(x,y,r*.49,k===1?'#ff4ac3':'#18abff');
    aura(x,y,r*.17,'#ffecfe');
    ctx.fillStyle=stops(ctx.createLinearGradient(x-r*.64,0,x+r*.64,0),['#ffffff00','#ffffff','#ffffff00']);
    ctx.fillRect(x-r*.64,y-1,r*1.28,1.8);
  }
  ctx.globalCompositeOperation='source-over';
  // Layered facets, reflected in the lake.
  for(let j=0;j<4;j++){
    const ly=horizon-(3-j)*r*.09;
    const ridge=(x:number)=>ly-r*(.95+j*.08)*Math.min(1.75,Math.abs(x-cx)/(w*.52))**1.5
      *(.68+.23*Math.sin(x*.013+j*1.4)+.11*Math.sin(x*.043+j)+.05*Math.cos(x*.123+j))
      -r*(.06+.048*Math.cos(x*.03+j)+rand()*.028);
    ctx.beginPath();ctx.moveTo(0,horizon);
    for(let x=0;x<w+3;x+=3)ctx.lineTo(x,ridge(x));
    ctx.lineTo(w,horizon);ctx.closePath();
    ctx.strokeStyle=['#e9aaff','#bb8dea','#7b7cff','#544899'][j];ctx.lineWidth=2;ctx.stroke();
    ctx.fillStyle=stops(ctx.createLinearGradient(0,ly-r*.8,0,horizon),[
      ['#6642a0','#341c70','#24184c','#0c0c2a'][j],['#de8fda','#7446b3','#372776','#16113c'][j]]);
    ctx.fill();
  }
  ctx.fillStyle=stops(ctx.createLinearGradient(0,horizon,0,h),['#8758cd','#231958','#09091e']);
  ctx.fillRect(0,horizon,w,h-horizon);
  for(let i=0;i<3100;i++){
    const t=rand(), x=cx+(rand()-.5)*w, y=horizon+t*(h-horizon);
    ctx.globalAlpha=rand()*(1-t*.83);
    ctx.fillStyle=Math.abs(x-cx)<r*(rand()*.86+.05)?(i%2?'#ffc9ef':'#be94ff'):i%3?'#171544':'#5760bd';
    ctx.fillRect(x,y,rand()*(t*48+6),.6+rand()*1.1);
  }
  ctx.globalAlpha=1;
}

export const Orbit = React.memo(function Orbit({ wide=false }: {wide?:boolean}){
  return useInk() ? <InkScene variant={wide ? 'banner' : 'cover'}/> : <Planet wide={wide}/>;
});
function Planet({ wide }: {wide:boolean}){
  const ref=React.useRef<HTMLCanvasElement>(null);
  React.useEffect(()=>{
    const frame=requestAnimationFrame(()=>{ if(ref.current) paint(ref.current,wide); });
    return ()=>cancelAnimationFrame(frame);
  },[wide]);
  return <div aria-hidden="true" className={'orbit-sky'+(wide?' orbit-wide':'')}>
    <canvas ref={ref}/><div className="orbit-light"/><i/><i/><i/>
  </div>;
}
