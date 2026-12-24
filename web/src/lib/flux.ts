import { isInk } from './appearance';
import { inkStroke } from './inkStroke';

// Effects never intercept an action. Each pulse is an independent, short-lived layer.
const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
const pref = 'workbench.flux';
let enabled = true;
try { enabled = localStorage.getItem(pref) !== 'off'; } catch { /* private browsing */ }
export function motionOn() { return enabled && !reduce.matches; }
export function toggleMotion() {
  enabled = !enabled;
  try { localStorage.setItem(pref, enabled ? 'on' : 'off'); } catch { /* session only */ }
  update();
}

const targets = 'button, summary, a.hub-btn, [role="button"], input[type="checkbox"]';
function control(node: EventTarget|null) {
  if (!(node instanceof Element)) return null;
  const el = node.closest<HTMLElement>(targets);
  return el && !el.closest(':disabled, [aria-disabled="true"], .monaco-editor, .ProseMirror, .wb-curtain, [inert]') ? el : null;
}
const layers = new Set<HTMLElement>();
const latest = new WeakMap<HTMLElement,Map<string,HTMLElement>>();
const springs = new Map<HTMLElement,Animation>();
function update(){
  document.documentElement.dataset.motion=motionOn()?'on':'off';
  if (!motionOn()) {
    reset();
    layers.forEach(el=>el.remove());
    layers.clear();
    springs.forEach(anim=>anim.cancel());
    springs.clear();
    document.querySelectorAll('.orbit-light').forEach(el=>el.getAnimations().forEach(a=>a.cancel()));
  }
  window.dispatchEvent(new Event('fluxchange'));
}

type Box = {left:number; top:number; width:number; height:number};
function floatAt(anchor:HTMLElement, box:Box, name:string, life:number){
  // Repeated presses replace the previous trail on this control.
  let effects=latest.get(anchor);
  if(!effects){ effects=new Map();latest.set(anchor,effects); }
  const old=effects.get(name);
  if(old){old.remove();layers.delete(old)}
  const layer=document.createElement('div');
  effects.set(name,layer);
  layer.className='flux-fx '+name;
  layer.setAttribute('aria-hidden','true');
  Object.assign(layer.style,{left:box.left+'px',top:box.top+'px',width:box.width+'px',height:box.height+'px'});
  // <dialog> is in the top layer and has its own clipping context.
  (anchor.closest('dialog[open]')||document.body).appendChild(layer);
  if(layers.size>=12){
    const oldest=layers.values().next().value;
    if(oldest){ oldest.remove(); layers.delete(oldest); }
  }
  layers.add(layer);
  window.setTimeout(()=>{
    layer.remove(); layers.delete(layer);
    if(effects.get(name)===layer) effects.delete(name);
  },life);
  return layer;
}

const decel='cubic-bezier(.14,.76,.2,1)';
function press({el,x,y}:Hit, down:boolean){
  // Anchor the scale to the actual contact point. A centre pivot moves edge clicks off the hit area.
  const transformOrigin=x+'px '+y+'px';
  const prev=springs.get(el);
  const from=prev ? getComputedStyle(el).scale : '1';
  prev?.cancel();
  const start=from==='none'?'1':from;
  const frames=down ? [{scale:start},{scale:'.948'}] : [
    {scale:start,offset:0,easing:'cubic-bezier(.14,.85,.28,1)'},
    {scale:'1.028',offset:.4,easing:'ease-in-out'},
    {scale:'.994',offset:.72,easing:'ease-out'},
    {scale:'1'}
  ];
  const a=el.animate(frames.map(f=>({...f,transformOrigin})),
    {duration:down?130:415,easing:down?decel:'linear',fill:down?'forwards':'none'});
  springs.set(el,a);
  const discard=()=>{if(springs.get(el)===a)springs.delete(el)};
  a.oncancel=discard;
  if(!down) a.onfinish=discard;
}

type Hit={el:HTMLElement;box:DOMRect; x:number;y:number; radius:string};
let held:Hit|null=null;
function hit(el:HTMLElement, event?:PointerEvent){
  const box=el.getBoundingClientRect();
  const radius=getComputedStyle(el).borderRadius;
  const x=event?event.clientX-box.left:box.width/2;
  const y=event?event.clientY-box.top:box.height/2;
  return {el,box,x,y,radius};
}

function ripple(h:Hit) {
  const {el,box,x,y,radius}=h;
  if (!box.width || !box.height) return;
  const glow=floatAt(el,box,'flux-ripple',675);
  glow.style.borderRadius=radius;
  const wave=document.createElement('i');
  const d=Math.min(660,Math.max(box.width,box.height)*2.2);
  Object.assign(wave.style,{width:d+'px',height:d+'px',left:x-d/2+'px',top:y-d/2+'px'});
  glow.appendChild(wave);
  wave.animate([{transform:'scale(.025)',opacity:.85},{opacity:.46,offset:.35},{transform:'scale(1)',opacity:0}],
    {duration:650,easing:'cubic-bezier(.18,.64,.26,1)',fill:'forwards'});
}

// Two tapered light trails diverge along the perimeter. SVG keeps the radius accurate even on tiny controls.
function shine(h:Hit){
  const {el,box,x,radius}=h;
  const w=box.width, b=box.height;
  if(!w||!b)return;
  if(isInk()){
    const big = el.matches('.primary, .wb-play, [role=tab], .wb-top nav button, .hub-filters button, .settings-nav button, .wb-chat-btn');
    const r = Math.round(Math.min(big ? 158 : 85, Math.max(w*.73, big ? 112 : 62)));
    const layer = floatAt(el, {left:box.left+x-r, top:box.top+h.y-r, width:2*r, height:2*r}, 'ink-stroke',big?850:675);
    inkStroke(layer,r,r,r,big);
    return;
  }
  const layer=floatAt(el,box,'flux-trace',890);
  layer.style.borderRadius=radius;
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg');
  svg.setAttribute('width',String(w)); svg.setAttribute('height',String(b));
  const r=Math.min(b/2, w/2,parseFloat(radius)||2);
  const origin=-(x/(2*(w+b)));
  for (const sign of [1,-1]){
    const arc=document.createElementNS(ns,'rect');
    arc.setAttribute('x','0'); arc.setAttribute('y','0');
    arc.setAttribute('width',String(w));arc.setAttribute('height',String(b));
    arc.setAttribute('rx',String(r));arc.setAttribute('pathLength','100');
    arc.setAttribute('stroke',sign>0?'#87ffff':'#ffa2fa');
    svg.appendChild(arc);
    arc.animate([
      {strokeDashoffset:String(origin*100),strokeDasharray:'1 99',opacity:1},
      {strokeDashoffset:String(origin*100+sign*32),strokeDasharray:'24 76',opacity:1,offset:.48},
      {strokeDashoffset:String(origin*100+sign*74),strokeDasharray:'0 100',opacity:0}
    ],{duration:815,fill:'forwards',easing:'cubic-bezier(.2,.53,.24,1)'});
  }
  layer.appendChild(svg);
  const mask=document.createElement('div');
  const streak=document.createElement('i');
  mask.appendChild(streak);layer.appendChild(mask);
  const dir=x>w/2?-1:1;
  streak.animate([{transform:'translateX('+(-130*dir)+'%) skewX(-26deg)',opacity:.18},
    {opacity:.98,offset:.43},{transform:'translateX('+(130*dir)+'%) skewX(-26deg)',opacity:0}],
    {duration:550,easing:'cubic-bezier(.38,.08,.14,1)',fill:'forwards'});
  for(let i=0;i<6;i++){
    const spark=document.createElement('span'), k=i%2?1:-1;
    spark.style.left=(w*(.1+.16*i))+'px';spark.style.top=(k<0?0:b)+'px';
    layer.appendChild(spark);
    const dx=(i-2.5)*10,dy=k*(10+(i%3)*9);
    spark.animate([{transform:'scale(.1)',opacity:.05},{opacity:.96,offset:.18},
      {transform:'translate('+(dx*.72)+'px,'+(dy*.36)+'px) scale(1.25)',opacity:.72,offset:.55},
      {transform:'translate('+dx+'px,'+dy+'px) scale(.1)',opacity:0}],
      {duration:660+i*26,fill:'both',easing:'cubic-bezier(.15,.51,.18,1)'});
  }
}

const impact='.primary, .wb-play, .hub-filters button, .wb-top nav button, .wb-chat-btn, .wb-types button';
function release(fire:boolean){
  if(!held)return;
  const h=held;
  held=null;
  if(isInk() && h.el.matches(impact)){
    window.dispatchEvent(new Event(fire && motionOn()?'inkstrike':'inkcancel'));
  }
  if(!fire||!motionOn()){
    springs.get(h.el)?.cancel();springs.delete(h.el);
    return;
  }
  if(h.el.isConnected) press(h,false);
  else { springs.get(h.el)?.cancel();springs.delete(h.el); }
  shine(h);
}
function start(el:HTMLElement,event?:PointerEvent){
  release(false);
  held=hit(el,event);
  if(isInk()&&el.matches(impact))window.dispatchEvent(new Event('inkpress'));
  press(held,true);ripple(held);
}

// The hover highlight catches up exponentially, independent of the display frame rate.
let hover:HTMLElement|null=null, lamp:HTMLDivElement|null=null;
let frame=0, stamp=0, px=0, py=0, tx=0, ty=0;
function clearHover(){
  if(frame)cancelAnimationFrame(frame);
  frame=0;stamp=0;lamp?.remove();lamp=null;hover=null;
}
function track(t:number){
  frame=0;
  if (!lamp||!hover?.isConnected) { clearHover(); return; }
  const s=1-Math.exp(-Math.min(80,stamp?t-stamp:20)/52);
  stamp=t;px+=(tx-px)*s;py+=(ty-py)*s;
  const spot=lamp.firstElementChild as HTMLElement;
  spot.style.transform='translate3d('+px+'px,'+py+'px,0)';
  if(Math.abs(tx-px)+Math.abs(ty-py)>.45) frame=requestAnimationFrame(track);
}
function move(e:PointerEvent){
  if(e.pointerType==='touch'||!motionOn())return;
  const el=control(e.target);
  if(!el){ if(lamp)clearHover();return; }
  if(hover!==el){
    clearHover();
    const b=el.getBoundingClientRect();
    lamp=document.createElement('div');lamp.className='flux-fx flux-hover';
    lamp.setAttribute('aria-hidden','true');lamp.appendChild(document.createElement('i'));
    Object.assign(lamp.style,{left:b.left+'px',top:b.top+'px',width:b.width+'px',height:b.height+'px',
      borderRadius:getComputedStyle(el).borderRadius});
    (el.closest('dialog[open]')||document.body).appendChild(lamp);
    hover=el;px=b.width/2;py=b.height/2;
  }
  tx=e.clientX-parseFloat(lamp!.style.left);ty=e.clientY-parseFloat(lamp!.style.top);
  if(!frame)frame=requestAnimationFrame(track);
}
function reset(){ release(false);clearHover(); }

const groups='.wb-top nav, .wb-files, .wb-runbar, .hub-nav, .hub-filters > div, .settings-nav, .wb-types, .wb-tree .ftree';
const active=':scope > .selected, :scope > .current, :scope > .on, :scope > [aria-pressed="true"], .ftree-file.on';
// Measure just before React changes selection, then draw a single moving highlight along that rail.
function rail(el:HTMLElement){
  const group=el.closest(groups);
  const previous=group?.querySelector<HTMLElement>(active);
  if(!group||!previous)return;
  const b=previous.getBoundingClientRect();
  requestAnimationFrame(()=>{
    const target=group.querySelector<HTMLElement>(active);
    if(!motionOn()||!target||target===previous||!target.isConnected)return;
    const end=target.getBoundingClientRect();
    if(!end.width||!b.width)return;
    const vert=group.matches('.settings-nav,.ftree');
    const dx=b.left-end.left,dy=b.top-end.top;
    if((vert?Math.abs(dy):Math.abs(dx))>660)return;
    const box=vert?{left:end.left+1,top:end.top+5,width:3,height:end.height-10}
      :{left:end.left+5,top:end.bottom-3,width:end.width-10,height:3};
    const line=floatAt(target,box,'flux-rail'+(vert?' vertical':''),620);
    const transform=(t:number,s:number)=>'translate3d('+dx*t+'px,'+dy*t+'px,0) '+(vert?'scaleY':'scaleX')+'('+s+')';
    line.animate([{transform:transform(1,.64),opacity:.4},{transform:transform(.52,1.38),opacity:1,offset:.36},
      {transform:transform(-.035,1.04),opacity:1,offset:.76},{transform:transform(0,.93),opacity:0}],
      {duration:610,fill:'forwards',easing:'cubic-bezier(.27,.6,.14,1)'});
  });
}

let lastKey=-Infinity;
function typing(e:Event){
  if(!motionOn()||!(e.target instanceof HTMLElement)||performance.now()-lastKey<155)return;
  const tab=e.target.closest('.monaco-editor')?document.querySelector<HTMLElement>('.wb-tab.current'):e.target.closest<HTMLElement>('.chat-input-row, .login-card input, .hub-login-card input, .hub-filters input');
  if(!tab)return;
  lastKey=performance.now();
  const b=tab.getBoundingClientRect();
  const gleam=floatAt(tab,{left:b.left+4,top:b.bottom-2,width:b.width-8,height:2},'flux-writing',570);
  gleam.appendChild(document.createElement('i'));
}

export function mountFlux(){
  if(!Element.prototype.animate){enabled=false;update();return;}
  update();
  reduce.addEventListener('change',update);
  document.addEventListener('pointermove',move,{passive:true});
  document.addEventListener('pointerout',e=>{if(hover&&(!(e.relatedTarget instanceof Node)||!hover.contains(e.relatedTarget)))clearHover()});
  document.addEventListener('pointerdown',e=>{
    if(!motionOn()||e.button!==0||!e.isPrimary)return;
    const el=control(e.target);
    if(el)start(el,e);
  },true);
  document.addEventListener('pointerup',e=>{
    if(!held||!e.isPrimary)return;
    const {box}=held;
    release(e.clientX>=box.left-4&&e.clientX<=box.right+4&&e.clientY>=box.top-4&&e.clientY<=box.bottom+4);
  },true);
  document.addEventListener('pointercancel',reset,true);
  document.addEventListener('keydown',e=>{
    if(!motionOn()||e.repeat||e.isComposing||!['Enter',' '].includes(e.key))return;
    const el=control(e.target);
    if(el)start(el);
  },true);
  document.addEventListener('keyup',e=>{if(e.key==='Enter'||e.key===' ')release(true)},true);
  document.addEventListener('click',e=>{
    clearHover();
    if(!motionOn())return;
    const el=control(e.target);
    if(!el)return;
    if(e.detail===0&&held?.el!==el&&!(springs.get(el)?.playState==='running')){
      const h=hit(el);ripple(h);shine(h);press(h,false);
    }
    rail(el);
    if(el.matches(impact)){
      if(isInk()){
        // Enter may activate on key-down. Keep collecting until key-up.
        if(!held)requestAnimationFrame(() => { if(motionOn() && isInk()) window.dispatchEvent(new Event('inkstrike')); });
        return;
      }
      const star=document.querySelector<HTMLElement>('.orbit-sky .orbit-light');
      star?.getAnimations().forEach(a=>a.cancel());
      if(star)star.animate([{opacity:0,transform:'scale(.3)'},{opacity:.9,offset:.26},{opacity:0,transform:'scale(1.4)'}],
        {duration:1080,easing:decel});
    }
  },true);
  document.addEventListener('input',typing,true);
  document.addEventListener('scroll',clearHover,true);
  document.addEventListener('visibilitychange',reset);
  window.addEventListener('resize',reset);
  window.addEventListener('blur',reset);
}
