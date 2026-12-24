import type { Action } from './wash';

// A single swept segment per animation frame keeps the applied force
// independent of the number of pointer events delivered by the device.
export class Stirrer {
  private x=0;
  private y=0;
  private lastX=0;
  private lastY=0;
  private ready=false;
  private tap=false;
  private deep=false;
  private vx=0;
  private vy=0;

  move(x:number,y:number,deep=false){
    if(!this.ready){
      this.lastX=x;this.lastY=y;
      this.ready=true;
    }
    this.x=x;this.y=y;this.deep=deep;
  }

  dab(){
    this.tap=true;
  }

  reset(){
    this.ready=false;
    this.vx=this.vy=0;
  }

  apply(a:Action){
    a.fromX=this.lastX;a.fromY=this.lastY;
    a.x=this.x;a.y=this.y;
    const sx=this.x-this.lastX,sy=this.y-this.lastY;
    const distance=Math.hypot(sx,sy);
    this.lastX=this.x;this.lastY=this.y;
    const speed=distance/Math.max(.006,a.dt);
    const target=(this.deep?3.9:3.1)*Math.tanh(speed*(this.deep ? .82 : .68));
    const gain=target/Math.max(distance,.00001);
    const blend=1-Math.exp(-a.dt*74);
    this.vx+=(sx*gain-this.vx)*blend;
    this.vy+=(sy*gain-this.vy)*blend;
    a.dx=this.vx;a.dy=this.vy;
    // Negative pressure denotes a local tap, positive is a moving stroke.
    a.touch=this.tap?-1:this.ready&&distance>.00005?(this.deep?1.38:1):0;
    this.tap=false;
  }
}

export function initialAction():Action{
  return {time:.53,dt:1/60,age:10,grip:0,x:0,y:0,fromX:0,fromY:0,dx:0,dy:0,touch:0};
}
