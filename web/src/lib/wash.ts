import { vertex, advectWake, divergence, jacobi, projectWake, field, transport, blur, resolveInk } from './liquidShaders';

export type Action = {
  cx?:number; cy?:number; time: number; dt: number; grip: number; age: number;
  x: number; y: number; fromX: number; fromY: number; dx: number; dy: number; touch: number;
};
export type Frame = { cx:number; cy:number; scale:number };
type Target = { fb: WebGLFramebuffer; texture: WebGLTexture; w:number; h:number };
export type Wash = ReturnType<typeof createWash>;

export function createWash(canvas:HTMLCanvasElement, record=false) {
  const gl = canvas.getContext('webgl2',{alpha:false,antialias:false,depth:false,stencil:false,
    powerPreference:'low-power',preserveDrawingBuffer:record});
  if (!gl || !gl.getExtension('EXT_color_buffer_float')) throw Error('No floating point buffer');
  const free:(()=>void)[]=[];
  const destroy=()=>{while(free.length)free.pop()!()};
  const shader=(kind:number,source:string)=>{
    const s=gl.createShader(kind)!;
    gl.shaderSource(s,source);gl.compileShader(s);
    free.push(()=>gl.deleteShader(s));
    if(!gl.getShaderParameter(s,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(s) || 'Invalid shader');
    return s;
  };
  const vert=shader(gl.VERTEX_SHADER,vertex);
  const link=(source:string)=>{
    const program=gl.createProgram()!;
    free.push(()=>gl.deleteProgram(program));
    gl.attachShader(program,vert);gl.attachShader(program,shader(gl.FRAGMENT_SHADER,source));
    gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program)||'Shader link');
    gl.useProgram(program);
    const uniform=(name:string)=>gl.getUniformLocation(program,name);
    gl.uniform1i(uniform('beam'),0);gl.uniform1i(uniform('flowMap'),1);gl.uniform1i(uniform('paint'),2);
    gl.uniform1i(uniform('wake'),3);gl.uniform1i(uniform('pressure'),4);
    const par=Object.fromEntries('span origin pixel cell wakeGain previous focus pointer clock stepTime touch grip age fresh'.split(' ').map(k=>[k,uniform(k)]));
    return (target:Target|null,a:Action)=>{
      gl.useProgram(program);
      gl.bindFramebuffer(gl.FRAMEBUFFER,target?.fb??null);
      gl.viewport(0,0,target?.w??canvas.width,target?.h??canvas.height);
      gl.uniform2f(par.origin,view.cx,1-view.cy);
      gl.uniform2f(par.span,canvas.width/canvas.height*view.scale,view.scale);
      gl.uniform2f(par.pixel,1/dye.w,1/dye.h);
      gl.uniform2f(par.cell,1/current.w,1/current.h);
      gl.uniform1f(par.wakeGain,Math.min(1,remaining*2));
      gl.uniform2f(par.previous,a.fromX,a.fromY);
      gl.uniform2f(par.focus,a.cx??0,a.cy??0);
      gl.uniform1f(par.clock,a.time);gl.uniform1f(par.stepTime,a.dt);
      gl.uniform1f(par.grip,a.grip);gl.uniform1f(par.age,a.age);
      gl.uniform1f(par.fresh,first?1:0);gl.uniform1f(par.touch,a.touch);
      gl.uniform4f(par.pointer,a.x,a.y,a.dx,a.dy);
      gl.drawArrays(gl.TRIANGLES,0,3);
    };
  };
  function makeTexture() {
    const tex=gl!.createTexture()!;
    gl!.bindTexture(gl!.TEXTURE_2D,tex);
    free.push(()=>gl!.deleteTexture(tex));
    gl!.texParameteri(gl!.TEXTURE_2D,gl!.TEXTURE_MIN_FILTER,gl!.LINEAR);
    gl!.texParameteri(gl!.TEXTURE_2D,gl!.TEXTURE_MAG_FILTER,gl!.LINEAR);
    gl!.texParameteri(gl!.TEXTURE_2D,gl!.TEXTURE_WRAP_S,gl!.CLAMP_TO_EDGE);
    gl!.texParameteri(gl!.TEXTURE_2D,gl!.TEXTURE_WRAP_T,gl!.CLAMP_TO_EDGE);
    return tex;
  }
  const buffer=():Target=>{
    const fb=gl.createFramebuffer()!;
    free.push(()=>gl.deleteFramebuffer(fb));
    return {fb,texture:makeTexture(),w:0,h:0};
  };
  const allocate=(target:Target,w:number,h:number)=>{
    target.w=w;target.h=h;
    gl.bindTexture(gl.TEXTURE_2D,target.texture);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA16F,w,h,0,gl.RGBA,gl.HALF_FLOAT,null);
    gl.bindFramebuffer(gl.FRAMEBUFFER,target.fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,target.texture,0);
    if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)throw Error('No float target');
  };
  const bind=(unit:number,tex:WebGLTexture|null)=>{
    gl.activeTexture(gl.TEXTURE0+unit);gl.bindTexture(gl.TEXTURE_2D,tex);
  };
  const glow=Array.from({length:5},()=>buffer());
  const velocity=buffer();
  const current=buffer(), predicted=buffer(), pressureA=buffer(), pressureB=buffer();
  let remaining=0;
  let dye=buffer(),back=buffer(),first=true;
  let view:Frame={cx:.5,cy:.5,scale:1};
  const resize=(width:number,height:number,frame:Frame)=>{
    view=frame;
    const w=Math.max(2,Math.round(width)),h=Math.max(2,Math.round(height));
    if(w===canvas.width && h===canvas.height && dye.w)return;
    canvas.width=w;canvas.height=h;
    const k=Math.min(.94,1100/Math.max(w,h));
    const detail=Math.min(.52,422/Math.max(w,h));
    allocate(velocity,Math.ceil(w*detail),Math.ceil(h*detail));
    const grid=Math.min(.61,280/Math.max(w,h));
    for(const dst of [current,predicted,pressureA,pressureB]){
      allocate(dst,Math.max(2,Math.round(w*grid)),Math.max(2,Math.round(h*grid)));
    }
    remaining=0;
    glow.forEach((target,i)=>{
      const factor=k/Math.pow(2,i+1);
      allocate(target,Math.max(2,Math.round(w*factor)),Math.max(2,Math.round(h*factor)));
    });
    for(const dst of [dye,back])allocate(dst,Math.ceil(w*k),Math.ceil(h*k));
    first=true;
  };
  try {
    const impulse=link(advectWake),div=link(divergence),solve=link(jacobi),project=link(projectWake);
    const velocityPass=link(field),dyePass=link(transport),blurPass=link(blur),render=link(resolveInk);
    const draw=(action:Action,display=true)=>{
      bind(0,null);bind(1,null);bind(2,dye.texture);
      bind(3,current.texture);bind(4,null);
      if(action.touch!==0)remaining=3.6;
      // No pressure iterations during ambient flow. The last half-second
      // fades out the tiny residual before the grid is cleared.
      if(remaining>0){
        impulse(predicted,action);
        bind(3,predicted.texture);
        div(pressureA,action);
        for(let i=0;i<4;i++){
          bind(4,pressureA.texture);solve(pressureB,action);
          bind(4,pressureB.texture);solve(pressureA,action);
        }
        bind(4,pressureA.texture);project(current,action);
        remaining=Math.max(0,remaining-action.dt);
        if(!remaining)gl.clear(gl.COLOR_BUFFER_BIT);
        bind(3,current.texture);bind(4,null);
      }
      velocityPass(velocity,action);
      bind(1,velocity.texture);
      dyePass(back,action);
      const temp=dye;dye=back;back=temp;
      first=false;
      if(display){
        let src=dye;
        for(const dst of glow){
          bind(2,src.texture);
          blurPass(dst,action);
          src=dst;
        }
        bind(0,glow[0].texture);bind(1,glow[2].texture);
        bind(3,glow[3].texture);bind(4,glow[4].texture);
        bind(2,dye.texture);render(null,action);
      }
    };
    return {resize,draw,destroy};
  } catch(err){destroy();throw err;}
}
