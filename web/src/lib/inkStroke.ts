// The brush splits into two rotating wet banks. A travelling curl separates
// the bristles near the tip while the trailing edge drains into the paper.
const tau = Math.PI * 2;
const clamp = (n:number) => Math.max(0, Math.min(1, n));
type Brush = { sweep:number; radius:number; angle:number; bias:number; width:number; color:string };

export function inkStroke(layer: HTMLElement, cx: number, cy: number, radius: number, accent:boolean) {
  const canvas=document.createElement('canvas');
  const c=canvas.getContext('2d');
  if(!c) return;
  const scale=Math.min(devicePixelRatio||1,2);
  const size=radius*2;
  canvas.width=canvas.height=Math.ceil(size*scale);
  canvas.style.cssText='width:100%;height:100%;display:block';
  layer.appendChild(canvas);
  c.setTransform(scale,0,0,scale,cx*scale,cy*scale);
  const angle=-.36+(Math.random()-.5)*.32;
  // Broken splayed bristles around a scarlet underpainting and a fine gold edge.
  const marks: Brush[] = [];
  for(let side=0;side<2;side++) {
    const bearing=angle+Math.PI*side;
    for(let j=0;j<16;j++) {
      const base = j<3;
      marks.push({
        angle:bearing+(base?0:(Math.random()-.5)*.22),
        sweep:base?1.05:1.05+Math.random()*.52,
        radius:radius*(base ? .8 : .54+.39*Math.random())*(side ? .81 : 1),
        bias:base?j*1.2:(Math.random()-.5)*(accent?18:11),
        width:base?[1,.71,.38][j]*(accent?15:8):.32+Math.random()*1.03,
        color: base ? ['#130f0b','#b72410','#260f0a'][j] : j%3===0 ? '#ea5327' : j%2 ? '#fff3c8' : '#ffbf57',
      });
    }
  }
  const drops=Array.from({length:accent?36:19},(_,i)=>({
    angle: angle+Math.PI*(i%2)+(Math.random()-.5)*1.55,
    length: radius*(.23+Math.random()*.65),
    speed: .57+.43*Math.random(),
    radius: Math.random()**3*(accent?3.6:2.15)+.4, curve:(Math.random()-.5)*19,
    color: ['#170e07','#c63114','#e95714','#ffe7b3'][i%4],
  }));
  const start=performance.now();
  const ease=(t:number)=>1-(1-clamp(t))**3;
  const shine=c.createRadialGradient(0,0,0,0,0,radius*.43);
  shine.addColorStop(0,'#fff7c2');shine.addColorStop(.27,'#ffa6247a');shine.addColorStop(1,'#e2450600');
  const paint=(now:number)=>{
    const p=clamp((now-start)/(accent?820:625));
    if(!layer.isConnected || p>=1){ canvas.remove();return; }
    c.clearRect(-cx,-cy,size,size);
    const tip=ease(p*1.72);
    const tail=clamp((p-.038)*1.35)**1.06;
    const fade=1-p**1.5;
    c.save();
    c.rotate(angle);c.scale(1.85,.47);
    c.globalAlpha=(1-clamp(p*2.5))*.94;
    c.fillStyle=shine;c.fillRect(-radius,-radius,size,size);
    c.restore();
    if(tip>tail) for (const m of marks) {
      c.save();
      c.rotate(m.angle-.2+.42*tip+.26*tail);
      c.beginPath();
      for(let side=1;side>=-1;side-=2) for(let i=0;i<=38;i++){
        const u=side>0?i/38:1-i/38;
        const v=tail+(tip-tail)*u;
        const a=(v-.5)*m.sweep;
        const x=m.radius*(Math.sin(a)+Math.sin(.5*m.sweep))/m.sweep;
        const y=m.radius*(Math.cos(a)-Math.cos(.5*m.sweep))*.9+m.bias*Math.sin(Math.PI*v);
        const rim=Math.sin(u*Math.PI)**.62;
        const bend=Math.sin(v*13-p*8)*4.3+Math.sin(v*31+p*12)*1.35;
        const width=m.width*rim*(1-.46*v)*(.87+.18*Math.sin(v*41+side+p*9)+.14*Math.sin(v*127));
        const curl=v*v*tip*radius*.137,theta=v*8+p*5+m.bias*.042;
        c.lineTo(x+curl*Math.cos(theta),y+curl*Math.sin(theta)+rim*bend+side*width);
      }
      c.closePath();c.globalAlpha=(m.width>2 ? .84 : .9)*fade;c.fillStyle=m.color;c.fill();
      c.restore();
    }
    for(const d of drops) {
      const t=clamp(p/d.speed);
      const slide=1-(1-t)**3.7;
      const x=Math.cos(d.angle)*d.length*slide;
      const y=Math.sin(d.angle)*d.length*slide+d.curve*t*t;
      c.globalAlpha=(1-t)**1.15;
      c.fillStyle=d.color;
      c.beginPath(); c.ellipse(x,y,d.radius*(1+4*(1-slide)),d.radius*.62,d.angle,0,tau);c.fill();
    }
    requestAnimationFrame(paint);
  };
  requestAnimationFrame(paint);
}
