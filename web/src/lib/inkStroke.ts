// Two tapered streams curl around the contact. Their shared glow is painted
// in the same pass so a button never needs its own WebGL context.
const clamp = (x:number) => Math.max(0, Math.min(1,x));

export function inkStroke(layer: HTMLElement, cx:number, cy:number, radius:number, accent:boolean) {
  const canvas=document.createElement('canvas');
  const c=canvas.getContext('2d');
  if(!c)return;
  const scale=Math.min(devicePixelRatio||1,2);
  const size=radius*2;
  canvas.width=canvas.height=Math.ceil(size*scale);
  canvas.style.cssText='width:100%;height:100%;display:block';
  layer.appendChild(canvas);
  c.setTransform(scale,0,0,scale,cx*scale,cy*scale);
  const angle=(Math.random()-.5)*.52-.17;
  const flash=c.createRadialGradient(0,0,0,0,0,radius*.37);
  flash.addColorStop(0,'#fff2fa');
  flash.addColorStop(.33,'#ff73eb8a');
  flash.addColorStop(1,'#9542ff00');
  const streams=['#ff63e7','#ff8255'].map(color=>{
    const g=c.createLinearGradient(0,0,radius*.82,0);
    g.addColorStop(0,'#ac69ff00');
    g.addColorStop(.41,'#a760ff');
    g.addColorStop(.8,color);
    g.addColorStop(1,'#ffe4fd');
    return g;
  });
  const start=performance.now();
  const paint=(now:number)=>{
    const t=clamp((now-start)/(accent?785:605));
    if(!layer.isConnected||t>=1){ canvas.remove();return; }
    c.clearRect(-cx,-cy,size,size);
    const front=1-(1-clamp(t*1.49))**3;
    const tail=t*t*(3-2*t);
    c.save();
    c.rotate(angle);c.scale(1.5,.60);
    c.globalAlpha=(1-clamp(t*2.5))**2;
    c.fillStyle=flash;c.fillRect(-radius,-radius,size,size);
    c.restore();
    streams.forEach((color,i)=>{
      c.save();
      c.rotate(angle+i*Math.PI+.33*tail);
      c.beginPath();
      for(let side=1;side>=-1;side-=2)for(let j=0;j<=58;j++){
        const k=side>0?j/58:1-j/58;
        const u=tail+(front-tail)*k;
        const spin=clamp((u-.54)/.46);
        const a=spin*6.9+.63*t;
        const curl=radius*.145*(1-.74*spin);
        const x=radius*.67*Math.min(u/.72,1.)+curl*spin*Math.sin(a);
        const y=radius*(.109*Math.sin(5.2*u-t)-.04)+curl*spin*Math.cos(a);
        const width=(accent?4.2:2.7)*Math.sin(k*Math.PI)**.57*(1.2-.52*u);
        c.lineTo(x,y+side*width);
      }
      c.closePath();
      c.globalAlpha=.92*(1-tail);
      c.fillStyle=color;c.shadowColor=i?'#ff5966':'#da42ff';
      c.shadowBlur=(accent?14:8)*scale;
      c.fill();
      c.restore();
    });
    requestAnimationFrame(paint);
  };
  requestAnimationFrame(paint);
}
