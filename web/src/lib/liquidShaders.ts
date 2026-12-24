// All pigment coordinates are measured in screen heights, with Y pointing up.
// An analytic velocity field with paired vortices drives a persistent dye buffer.
// The field is cheap to sample at RK2 midpoints, independently of display DPI.
export const vertex = `#version 300 es
precision highp float;
out vec2 uv;
void main(){
  vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  uv=p;
  gl_Position=vec4(p*2.-1.,0.,1.);
}`;

const core = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 outColor;
uniform sampler2D beam, flowMap, paint;
uniform sampler2D wake, pressure;
uniform vec2 span, origin, pixel, cell, previous, focus;
uniform float wakeGain;
uniform vec4 pointer;
uniform float clock, stepTime, grip, age, touch, fresh;
vec2 turn(vec2 p){return vec2(-p.y,p.x);}
float gauss(float x){return exp(-x*x);}
float sat(float v){return clamp(v,0.,1.);}
vec2 world(){return (uv-origin)*span;}
`;

// A second, persistent velocity grid carries the momentum of the pointer.
// Advect the old wake, apply the swept contact, then project out divergence.
// All velocities are in world units per second, including on wide banners.
export const advectWake = core+`
void main(){
  vec2 p=world();
  vec2 v=texture(wake,uv).xy;
  vec2 mid=texture(wake,uv-.39*stepTime*v/span).xy;
  vec2 q=uv-.78*stepTime*mid/span;
  vec2 dx=vec2(cell.x,0.),dy=vec2(0.,cell.y);
  vec2 mean=.25*(texture(wake,q-dx).xy+texture(wake,q+dx).xy+
                 texture(wake,q-dy).xy+texture(wake,q+dy).xy);
  v=mix(texture(wake,q).xy,mean,min(.26,stepTime*6.))*exp(-stepTime*1.92);
  if(touch<0.){
    vec2 local=(p-pointer.xy)/.109;
    v+=turn(local)*2.7*exp(-dot(local,local));
  }else if(touch>0.){
    vec2 stroke=pointer.xy-previous;
    float u=sat(dot(p-previous,stroke)/max(1e-8,dot(stroke,stroke)));
    float speed=length(pointer.zw);
    float size=(.040+.019*sat(speed*.47))*touch*clamp(min(span.x,span.y)*1.32,.66,1.08);
    vec2 r=(p-mix(previous,pointer.xy,u))/size;
    // Divergence-free dipole: pigment pushed at the tip returns along
    // both flanks. Sweeping the segment avoids gaps on fast flicks.
    vec2 side=turn(r);
    vec2 force=pointer.zw-2.*side*dot(side,pointer.zw);
    float entrain=(1.-exp(-stepTime*30.))*exp(-dot(r,r));
    v+=entrain*(force*.33-v);
  }
  outColor=vec4(v*min(1.,1.24/max(.01,length(v))),0.,1.);
}`;

export const divergence = core+`
void main(){
  vec2 x=vec2(cell.x,0.),y=vec2(0.,cell.y);
  vec2 dx=texture(wake,uv+x).xy-texture(wake,uv-x).xy;
  vec2 dy=texture(wake,uv+y).xy-texture(wake,uv-y).xy;
  outColor=vec4(0.,.5*(dx.x+dy.y),.5*(dx.y-dy.x),1.);
}`;

// Square world cells. Pressure is stored divided by cell width so that
// both the Jacobi solve and projection work in grid coordinates.
export const jacobi = core+`
void main(){
  vec2 x=vec2(cell.x,0.),y=vec2(0.,cell.y);
  vec4 d=texture(pressure,uv);
  d.x=(texture(pressure,uv+x).x+texture(pressure,uv-x).x+
       texture(pressure,uv+y).x+texture(pressure,uv-y).x-d.y)*.25;
  outColor=d;
}`;

export const projectWake = core+`
void main(){
  vec2 x=vec2(cell.x,0.),y=vec2(0.,cell.y);
  vec3 l=texture(pressure,uv-x).xyz,r=texture(pressure,uv+x).xyz;
  vec3 b=texture(pressure,uv-y).xyz,t=texture(pressure,uv+y).xyz;
  vec2 v=texture(wake,uv).xy-.5*vec2(r.x-l.x,t.x-b.x);
  // Restore fine rolls lost to bilinear advection.
  vec2 grad=vec2(abs(r.z)-abs(l.z),abs(t.z)-abs(b.z));
  float curl=texture(pressure,uv).z;
  v-=turn(grad)/max(.001,length(grad))*curl*stepTime*9.;
  v*=smoothstep(vec2(0.),cell*2.,min(uv,1.-uv));
  outColor=vec4(v,curl,1.);
}`;

// The surrounding liquid is mostly clear. Three separated pairs of
// counter-rotating vortices carry brief injections of light into the picture.
export const field=core+`
vec2 vortex(vec2 r) {
  float d=dot(r,r);
  return turn(r)*(.0068/(d+.00078))*exp(-d*12.);
}
vec2 pair(vec2 q,vec2 wing) {
  return vortex(q-wing)-vortex(q+wing);
}
float source(vec2 q,vec2 axis) {
  float x=dot(q,axis),y=dot(q,turn(axis));
  return exp(-x*x*390.-y*y*100.);
}
void main(){
  // Wide, shallow headers give each pair more horizontal room to roll.
  float wide=smoothstep(2.12,3.36,span.x/span.y);
  float s=mix(clamp(min(span.y,span.x*1.25),.72,1.08),1.045,wide);
  vec2 p=world()/s;
  vec2 v=vec2(.008*sin(clock*.62+6.*p.y),.011*cos(clock*.57+7.*p.x));
  float light=0.,tint=0.;
  for(int i=0;i<3;i++){
    float j=float(i);
    float phase=clock*.68+j*2.41;
    float life=mod(clock+j*1.29-.28,3.87);
    vec2 center=i==0?vec2(-.162,.303):i==1?vec2(.095,.045):vec2(-.235,-.269);
    center+=vec2(.117*sin(phase*.83),.077*cos(phase*1.23));
    vec2 row=vec2((i==0?.48:i==1?.0:-.46)+.146*sin(phase*.71),.49*center.y);
    center=mix(center,row,wide);
    float angle=(i==0?-1.88:i==1?.24:.59)+.55*sin(clock*.45+j*2.7);
    vec2 normal=vec2(cos(angle),sin(angle));
    float radius=i==1?.070:i==0?.113:.095;
    vec2 wing=turn(normal)*radius;
    vec2 q=p-center;
    if(dot(q,q)>.50)continue;
    vec2 u=pair(q,wing);
    v+=u*(1.24+.24*sin(phase));
    v+=.024*vec2(cos(45.*p.y+clock),sin(43.*p.x+phase))*exp(-31.*dot(q,q));
    float strength=i==1?.50:i==0?1.12:1.29;
    vec2 feed=q+normal*.019;
    if(life<1. && dot(q,q)<.090){
      for(int k=0;k<8;k++)feed-=.065*(pair(feed,wing)-normal*.035);
    }
    float drop=source(feed,normal)*strength*exp(-life*4.8)*stepTime*10.0;
    if(fresh>.5 && dot(q,q)<.137){
      // Start mid-roll even on the first frame of a freshly mounted panel.
      vec2 r=q;
      float dt=(i==1?.038:i==0?.065:.05);
      for(int k=0;k<24;k++){
        vec2 back=pair(r,wing)-normal*.037;
        r-=dt*(pair(r-.5*dt*back,wing)-normal*.037);
      }
      drop+=strength*1.98*source(r+normal*.014,normal);
    }
    if(drop>light){
      light=drop;
      tint=(i==0?.837:i==1?.826:(fresh>.5?.12:.091+.052*sin(6.*life-.67)))+.011*sin(phase);
    }
  }
  vec2 cursor=world()-focus;
  float r=length(cursor);
  float pulse=exp(-age*3.5);
  float travel=length(texture(wake,uv).xy)*wakeGain;
  v*=s*(1.-.8*smoothstep(.02,.37,travel));
  v+=texture(wake,uv).xy*wakeGain*.94;
  v+=(turn(cursor)*8.8-cursor*1.37)*grip*exp(-r*r*18.);
  v+=(cursor*6.4+turn(cursor)*8.9)*pulse*exp(-r*r*17.);
  outColor=vec4(v,light,tint);
}`;

// Carry emissive RGB and optical thickness together. A new stroke deposits
// dye along the entire swept segment, so fast movements leave no gaps.
export const transport=core+`
vec3 spectrum(float h){
  vec3 c=clamp(abs(fract(h+vec3(0.,.667,.333))*6.-3.)-1.,0.,1.);
  return c*c*vec3(1.,.87,1.)+.003;
}
void main(){
  vec4 f=texture(flowMap,uv);
  vec2 q=uv-stepTime*texture(flowMap,uv-.5*stepTime*f.xy/span).xy/span;
  vec4 d=texture(paint,q);
  vec4 l=texture(paint,q-vec2(pixel.x,0.)),r=texture(paint,q+vec2(pixel.x,0.));
  vec4 b=texture(paint,q-vec2(0.,pixel.y)),t=texture(paint,q+vec2(0.,pixel.y));
  vec4 lower=min(min(l,r),min(b,t)),upper=max(max(l,r),max(b,t));
  d=clamp(d+(d-(l+r+b+t)*.25)*min(.22,stepTime*6.1),lower,upper);
  d*=exp(-stepTime*.76);
  if(fresh>.5)d=vec4(0.);
  d+=vec4(spectrum(f.w),1.)*f.z;
  vec2 p=world();
  float scale=clamp(min(span.x*1.4,span.y),.68,1.05);
  float ink=0.;
  if(touch!=0.){
    vec2 sweep=pointer.xy-previous;
    float part=sat(dot(p-previous,sweep)/max(1e-8,dot(sweep,sweep)));
    vec2 dist=p-mix(previous,pointer.xy,part);
    float size=(touch<0.?.044:.024*touch)*scale;
    float load=touch<0.?.87:(1.-exp(-stepTime*(4.+23.*length(pointer.zw))))*.37;
    ink=load*exp(-dot(dist,dist)/(size*size));
  }
  float reach=length(p-focus);
  ink+=stepTime*grip*2.9*gauss((reach-.068-.012*sin(20.*(p.x+p.y)-clock*4.))/.019);
  ink+=stepTime*exp(-age*8.)*5.*gauss((reach-.062)/.019);
  float hue=.927+.164*sin(clock*1.63)+.071*sin(.89*clock);
  d+=vec4(spectrum(hue),1.)*ink;
  // Gentle absorption keeps a stationary point from turning white.
  d*=inversesqrt(1.+stepTime*1.55*d.a*d.a);
  outColor=d;
}`;

// Five successively wider, half-resolution filters form a soft coloured
// halo. Never sample the active render target.
export const blur=core+`
void main(){
  vec2 r=1.32/vec2(textureSize(paint,0));
  vec4 sum=texture(paint,uv)*4.;
  sum+=texture(paint,uv+r)+texture(paint,uv-r);
  sum+=texture(paint,uv+vec2(r.x,-r.y))+texture(paint,uv+vec2(-r.x,r.y));
  outColor=sum*.125;
}`;

export const resolveInk=core+`
void main(){
  vec4 c=texture(paint,uv);
  vec2 px=vec2(pixel.x,0.),py=vec2(0.,pixel.y);
  float dx=texture(paint,uv+px).a-texture(paint,uv-px).a;
  float dy=texture(paint,uv+py).a-texture(paint,uv-py).a;
  vec2 slope=vec2(dx,dy)/max(.0001,pixel.y*span.y);
  float shade=inversesqrt(1.+.004*dot(slope,slope));
  float shine=pow(max(0.,dot(normalize(vec3(slope*.084,1.)),vec3(.44,.67,.6))),8.);
  // Brighten a narrow curved lip without flattening the entire centre.
  float edge=length(slope);
  float rim=(1.-exp(-.020*edge))*(.57+1.03*shine);
  vec3 light=c.rgb*(.072+.92*shade+.95*shine+rim/(.086+c.a));
  vec3 close=texture(beam,uv).rgb;
  vec3 mid=texture(flowMap,uv).rgb;
  vec3 far=texture(wake,uv).rgb;
  vec3 haze=texture(pressure,uv).rgb;
  vec3 col=light+.09*close+.20*mid+.34*far+.55*haze;
  vec3 black=vec3(.039,.035,.046);
  vec2 p=world();
  black+=vec3(.062,.004,.056)*exp(-3.5*dot(p-vec2(.02,.19),p-vec2(.02,.19)));
  black+=vec3(.083,.019,.003)*exp(-4.9*dot(p+vec2(.35,.39),p+vec2(.35,.39)));
  col=black+1.30*col/(1.+.59*col);
  outColor=vec4(col,1.);
}`;
